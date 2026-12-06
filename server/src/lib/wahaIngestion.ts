import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { contacts, conversations, conversationTags, messages, inboxes } from '../db/schema.js';
import { cache } from './cache.js';
import { WahaService, type Inbox } from './waha.js';
import { attach } from './storage.js';
import { fotoPrecisaAtualizar, salvarFotoPerfil } from './avatars.js';
import { createMessage, rebroadcast, messageStatusValue, type Message } from './messages.js';
import { createContact, findByAnyPhone, setJidIfFree, updateContact, likeEscape, type Contact } from './contacts.js';
import { broadcastConversations } from './realtime.js';
import { onAgentMessage, onClientReply } from './pipelines.js';
import { entrarSeSemFunil } from './funilEntrada.js';
import { conversationTagsOf, findOrCreateConversation, findOrCreateTag, addConversationTag, convStatusValue } from './conversations.js';

// Porte do WahaMessageIngestion da v1 — compartilhado entre o webhook (tempo real) e o
// WahaHistorySyncJob (histórico). Mesmo payload nos dois casos (evento message.any da WAHA).

const TIPOS_SISTEMA_SEM_CONTEUDO = ['notification_template', 'biz_content_placeholder', 'e2e_notification', 'gp2', 'call_log', 'ciphertext', 'protocol'];

export type WahaPayload = {
  id?: string; fromMe?: boolean; from?: string; to?: string; body?: string; timestamp?: number;
  hasMedia?: boolean; media?: { url?: string; mimetype?: string; filename?: string } | null;
  _data?: { type?: string; notifyName?: string } | null;
  replyTo?: { id?: string; participant?: string; body?: string | null; hasMedia?: boolean; _data?: Record<string, unknown> | null } | null;
};

/** Mensagem citada (cliente respondeu "em cima" de outra): acha a original no CRM pelo id do WhatsApp
 *  pra mostrar quem mandou e permitir pular até ela; sem achar, guarda só o trecho que a WAHA mandou. */
async function citacaoDe(accountId: number, payload: WahaPayload) {
  const r = isObj(payload.replyTo) ? payload.replyTo : null;
  const key = String(r?.id ?? '').split('_').pop() || '';
  if (!r || !key) return null;
  const q = isObj(r._data) ? r._data as Record<string, any> : {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  const tipo = ['image', 'video', 'audio', 'document', 'sticker'].find(t => q[`${t}Message`]) ?? null;
  const legenda = q.extendedTextMessage?.text || q[`${tipo}Message`]?.caption || q.conversation || '';
  let original: { id: number; senderType: string; text: string | null } | undefined;
  if (key.length >= 10) {
    const k = likeEscape(key);
    [original] = await db.select({ id: messages.id, senderType: messages.senderType, text: messages.text }).from(messages).where(and(
      eq(messages.accountId, accountId),
      sql`(${messages.sourceId} LIKE ${'%\\_' + k} OR ${messages.sourceId} LIKE ${'%\\_' + k + '\\_%'})`)).limit(1);
  }
  const body = String(r.body || legenda || original?.text || '').slice(0, 500) || null;
  return {
    key, message_id: original?.id ?? null,
    from_me: original ? original.senderType === 'User' : null,
    body, media: tipo || (r.hasMedia ? 'image' : null),
  };
}

// --- ganchos das próximas fases (Fluxos e Agente de IA). Até serem registrados, não fazem nada.
type FlowHooks = {
  continueWithReply: (conv: typeof conversations.$inferSelect, text: string) => Promise<boolean>;
  triggerByKeyword: (inbox: Inbox, conv: typeof conversations.$inferSelect, contact: Contact, text: string) => Promise<boolean>;
};
let flowHooks: FlowHooks = { continueWithReply: async () => false, triggerByKeyword: async () => false };
export function setFlowHooks(h: FlowHooks) { flowHooks = h; }

type AiResponder = (inbox: Inbox, conv: typeof conversations.$inferSelect, chatId: string) => Promise<void>;
let aiResponder: AiResponder | null = null;
export function setAiResponder(fn: AiResponder) { aiResponder = fn; }
// Agente de IA (lib/aiAgent): a caixa também atende com IA quando um agente ativo usa esse canal.
let aiHandlesInbox: (inboxId: number) => Promise<boolean> = async () => false;
export function setAiInboxCheck(fn: (inboxId: number) => Promise<boolean>) { aiHandlesInbox = fn; }
// disparo em massa (lib/disparos registra): cliente respondeu / pediu pra sair
let respostaDisparo: (contactId: number, conversationId: number, texto: string) => Promise<void> = async () => {};
export function setBroadcastReplyHook(fn: typeof respostaDisparo) { respostaDisparo = fn; }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** handle_message da v1. Retorna a mensagem criada, ou null se já existia/foi ignorada. */
export async function handleMessage(inbox: Inbox, payload: WahaPayload, opts: { historical?: boolean } = {}): Promise<Message | null> {
  const historical = !!opts.historical;
  const sourceId = payload.id;
  if (!sourceId) return null;
  if (historical && await alreadyImported(inbox, payload)) return null;

  // id = "{fromMe}_{chatId}_{messageId}" — fonte mais confiável do chat (from/to são ambíguos)
  const idParts = String(sourceId).split('_');
  const chatId = idParts.length >= 3 ? idParts[1] : (payload.fromMe ? payload.to : payload.from);
  if (!chatId) return null;
  const isGroup = chatId.endsWith('@g.us');
  if (chatId === 'status@broadcast') return null; // Status/Stories, não é conversa

  const fromMe = !!payload.fromMe;
  let humanReplyViaPhone = false;

  if (fromMe && historical) {
    humanReplyViaPhone = true;
  } else if (fromMe) {
    if (await messageExists(sourceId)) return null; // eco do que o CRM/IA já salvou
    if (cache.read(`ai_is_replying_${inbox.id}_${chatId}`)) return null; // eco da IA/Fluxo em corrida
    if (cache.read(`sending_from_crm_${inbox.id}_${chatId}`)) return null; // eco do envio manual em corrida
    // eco da 1ª mensagem pra número novo: o contato ainda não tem jid (a trava acima não pega) e o
    // sourceId só é gravado depois do envio — reconhece pelo id real ou pelo mesmo texto em ±3 min
    if (await alreadyImported(inbox, payload)) return null;
    // intervenção humana real pelo celular: salva e pausa a IA
    humanReplyViaPhone = true;
    if (inbox.aiEnabled || await aiHandlesInbox(inbox.id)) {
      cache.write(`ai_paused_${inbox.id}_${chatId}`, Math.floor(Date.now() / 1000));
      void (async () => {
        try {
          const [conv] = await db.select({ id: conversations.id, accountId: conversations.accountId }).from(conversations)
            .innerJoin(contacts, eq(contacts.id, conversations.contactId))
            .where(and(eq(conversations.inboxId, inbox.id), eq(contacts.jid, chatId))).limit(1);
          if (conv) {
            const tag = await findOrCreateTag(conv.accountId, 'agente_off', '#f97316');
            await addConversationTag(conv.id, tag.id);
            broadcastConversations(conv.accountId, { event: 'conversation_tags_updated', conversation_id: conv.id, tags: await conversationTagsOf(conv.id) });
          }
        } catch (e) { console.error('Erro ao aplicar tag agente_off (Waha):', (e as Error).message); }
      })();
    }
  }

  if (await messageExists(sourceId)) return null;

  const tipoEvento = isObj(payload._data) ? payload._data.type : undefined;
  if (!String(payload.body ?? '').trim() && !payload.hasMedia && tipoEvento && TIPOS_SISTEMA_SEM_CONTEUDO.includes(tipoEvento)) {
    return null; // evento de protocolo do WhatsApp Business, sem conteúdo
  }

  const accountId = inbox.accountId!;
  const service = new WahaService(inbox);
  let contact: Contact | null;
  let contactPhoneFormatted: string;
  let contatoNovo = false;

  if (isGroup) {
    contact = await findByJid(accountId, chatId);
    if (!contact) {
      const groupName = await service.fetchGroupName(chatId);
      try {
        contact = await createContact({ accountId, jid: chatId, status: 'grupo', source: 'WhatsApp', name: groupName || `Grupo ${chatId.split('@')[0]}` });
      } catch {
        contact = await findByJid(accountId, chatId);
      }
    }
    contactPhoneFormatted = contact?.name ?? '';
  } else {
    let resolvedNumber: string | null = null;
    let resolvedName: string | null = null;
    if (chatId.endsWith('@lid')) {
      const resolved = await service.resolveContact(chatId);
      if (resolved?.id) {
        resolvedNumber = String(resolved.id).split('@')[0];
        const saved = resolved.name || null;
        if (saved && saved !== resolved.number) resolvedName = saved;
        resolvedName ||= resolved.pushname || null;
      }
    }
    const contactPhone = resolvedNumber || chatId.split('@')[0];
    contactPhoneFormatted = /^\d+$/.test(contactPhone) ? `+${contactPhone}` : contactPhone;

    contact = await findByAnyPhone(accountId, contactPhoneFormatted);
    contact ||= await findByJid(accountId, chatId);
    if (!contact) {
      contatoNovo = true;
      try {
        contact = await createContact({
          accountId, phone: contactPhoneFormatted, jid: chatId, source: 'WhatsApp',
          // notifyName é o nome de quem MANDOU: em mensagem nossa (fromMe) é o nome do próprio WhatsApp da loja
          name: resolvedName || (!fromMe && isObj(payload._data) ? payload._data.notifyName || null : null) || contactPhoneFormatted,
        });
      } catch {
        // 2 webhooks do mesmo chat em paralelo: quem perdeu a corrida busca de novo
        contact = (await findByAnyPhone(accountId, contactPhoneFormatted)) || (await findByJid(accountId, chatId));
      }
    }
  }
  if (!contact) return null;

  if (contact.status === 'blocked') return null;

  // contato que ficou só com o telefone como nome ganha o nome do WhatsApp quando o cliente escreve
  const nomeWhats = !fromMe && !isGroup && isObj(payload._data) ? String(payload._data.notifyName || '').trim() : '';
  if (nomeWhats && !contact.idJueri && (!contact.name || contact.name === contactPhoneFormatted || contact.name === contact.phone)) {
    contact = await updateContact(contact, { name: nomeWhats });
  }

  contact = await setJidIfFree(contact, chatId);

  if (chatId.endsWith('@lid') && !historical) void autoCuraLid(inbox, contact, chatId, contactPhoneFormatted, accountId);

  // foto de perfil: baixa e guarda no CRM (o link do WhatsApp expira e a foto sumia da tela)
  if (fotoPrecisaAtualizar(contact) && !historical) {
    const c = contact;
    void service.fetchProfilePictureUrl(chatId).then(url => (url ? salvarFotoPerfil(c, url) : null))
      .catch(e => console.error('Failed to fetch profile picture (Waha):', e.message));
  }

  // caixa por carteira: conversa nova já nasce com a dona da revendedora como atendente
  const conversation = await findOrCreateConversation(contact.id, inbox.id, { accountId, status: 0, userId: inbox.restrictByPortfolio ? contact.userId : null });
  const text = String(payload.body ?? '');
  let media = isObj(payload.media) ? payload.media : null;
  // com mídia, a v1 já mostrava a bolha na hora e reenviava quando o arquivo terminava de baixar
  // (motor GOWS: o webhook pode chegar com hasMedia mas sem media.url — o link é buscado em background)
  const mediaInBackground = !historical && !!(payload.hasMedia && (media?.url || payload.id));

  const record = await createMessage({
    accountId: conversation.accountId,
    conversationId: conversation.id,
    text,
    senderType: humanReplyViaPhone ? 'User' : 'Contact',
    senderId: humanReplyViaPhone ? null : contact.id,
    sourceId,
    replyTo: await citacaoDe(conversation.accountId, payload).catch(() => null),
    status: messageStatusValue('delivered'),
    ...(historical && Number(payload.timestamp) > 0 ? { createdAt: new Date(Number(payload.timestamp) * 1000), updatedAt: new Date(Number(payload.timestamp) * 1000) } : {}),
  }, { historical, skipBroadcast: !mediaInBackground });

  if (historical) {
    await attachHistoricalMedia(service, record, payload);
    return record;
  }

  // contato novo que chegou por esta caixa: cai no funil de entrada dela
  // (vale pra quem já tinha cadastro mas está "Sem funil" — lib/funilEntrada; qualquer caixa com etapa de entrada)
  const entrouAgora = !isGroup && await entrarSeSemFunil(inbox, contact.id).catch(e => { console.error('Funil de entrada —', e.message); return false; });

  if (mediaInBackground) {
    // download em background, com tentativas e timeout curto (nunca segura o webhook)
    void (async () => {
      try {
        let data: Buffer | null = null;
        for (const wait of [0, 2, 4]) {
          if (wait) await sleep(wait * 1000);
          if (!media?.url && payload.id) media = (await service.midiaDaMensagem(chatId, String(payload.id))) ?? media;
          if (media?.url) data = await service.downloadMedia(media.url, 10000);
          if (data) break;
        }
        const mimetype = media?.mimetype || 'application/octet-stream';
        let finalText = record.text;
        if (data) {
          const ext = mimetype.split('/').pop()?.split(';')[0] || 'bin';
          await attach('Message', record.id, 'attachment', data, media?.filename || `${sourceId}.${ext}`, mimetype);
          // (transcrição automática de áudio com IA: entra junto com o Agente de IA)
          if (!finalText) finalText = '📎 Anexo recebido';
        } else if (!finalText) {
          finalText = '📎 Arquivo não pôde ser baixado';
        }
        if (finalText !== record.text) await db.update(messages).set({ text: finalText, updatedAt: new Date() }).where(eq(messages.id, record.id));
        await rebroadcast(record.id);
      } catch (e) {
        console.error(`Erro fatal no download de mídia (Waha) para ${sourceId}:`, (e as Error).message);
      }
    })();
  } else if (!record.text) {
    await db.update(messages).set({ text: '📎 Arquivo não suportado ou vazio', updatedAt: new Date() }).where(eq(messages.id, record.id));
  }
  // cliente escreveu numa conversa fechada/adiada: reabre sempre (antes só reabria nos números com IA
  // ligada — nos outros a conversa ficava fechada e só aparecia pesquisando; Clara, 28/10)
  if (!fromMe && !isGroup && !humanReplyViaPhone) await reabrirSeFechada(conversation, contact);
  if (!mediaInBackground) await rebroadcast(record.id);

  if (!fromMe && !isGroup) void respostaDisparo(contact.id, conversation.id, text).catch(e => console.error('Resposta de disparo —', e.message));

  // Gatilhos 'quando o cliente responder' dos funis — em segundo plano, nunca atrasa o recebimento.
  // (a mensagem que acabou de pôr o contato no funil não move o card: ele fica em Novo Lead até a próxima)
  if (!fromMe && !isGroup && !entrouAgora) void onClientReply(contact.id).catch(e => console.error('Gatilho client_reply falhou —', e.message));
  // funcionária respondeu pelo celular: gatilho "quando a equipe mandar mensagem"
  if (humanReplyViaPhone && !isGroup && !entrouAgora) void onAgentMessage(contact.id).catch(e => console.error('Gatilho agent_message falhou —', e.message));

  // Fluxos (resposta pendente ou gatilho por palavra-chave). Grupo nunca aciona Fluxo nem IA.
  const flowHandled = !humanReplyViaPhone && !fromMe && !isGroup && (
    (await flowHooks.continueWithReply(conversation, text)) ||
    (await flowHooks.triggerByKeyword(inbox, conversation, contact, text)));

  if (!humanReplyViaPhone && !flowHandled && !isGroup && (inbox.aiEnabled || await aiHandlesInbox(inbox.id))) {
    await aiEngine(inbox, conversation, contact, chatId);
  }
  return record;
}

/** Mensagem do cliente reabre a conversa fechada ou adiada (o que o motor de IA da v1 fazia só com IA ligada). */
async function reabrirSeFechada(conversation: typeof conversations.$inferSelect, contact: Contact) {
  // arquivada volta pra lista quando a cliente manda mensagem (grupo nem chega aqui)
  if (conversation.archivedAt) {
    await db.update(conversations).set({ archivedAt: null }).where(eq(conversations.id, conversation.id));
    conversation.archivedAt = null;
    broadcastConversations(conversation.accountId, { event: 'conversation_updated', conversation: { id: conversation.id, archived: false } });
  }
  const status = conversation.status;
  if (status === convStatusValue('resolved')) {
    await db.update(conversations).set({ status: 0 }).where(eq(conversations.id, conversation.id));
    const atuais = await conversationTagsOf(conversation.id);
    const remover = atuais.filter(t => ['agente_off', 'com_atendente'].includes(t.name));
    for (const t of remover) await db.delete(conversationTags).where(and(eq(conversationTags.conversationId, conversation.id), eq(conversationTags.tagId, t.id)));
    broadcastConversations(conversation.accountId, { event: 'conversation_updated', conversation: { id: conversation.id, status: 'open', snoozed_until: null } });
    if (remover.length) broadcastConversations(conversation.accountId, { event: 'conversation_tags_updated', conversation_id: conversation.id, tags: await conversationTagsOf(conversation.id) });
  } else if (status === convStatusValue('snoozed')) {
    await db.update(conversations).set({ status: 0, snoozedUntil: null }).where(eq(conversations.id, conversation.id));
    broadcastConversations(conversation.accountId, { event: 'snooze_expired', conversation_id: conversation.id, contact_name: contact.name || contact.phone, reason: 'client_message' });
    broadcastConversations(conversation.accountId, { event: 'conversation_updated', conversation: { id: conversation.id, status: 'open', snoozed_until: null } });
  }
  conversation.status = 0;
}

/** Bloco "MOTOR DE IA" da v1: agenda a resposta com debounce de 8s. */
async function aiEngine(inbox: Inbox, conversation: typeof conversations.$inferSelect, contact: Contact, chatId: string) {
  if (cache.read(`ai_paused_${inbox.id}_${chatId}`)) return;
  if (!aiResponder) return;
  const key = `debounce_ai_${inbox.id}_${chatId}`;
  const now = Date.now() + Math.random();
  cache.write(key, now);
  const responder = aiResponder;
  setTimeout(() => {
    if (cache.read(key) === now) responder(inbox, conversation, chatId).catch(e => console.error('Erro fatal no Agente de IA (Waha):', e.message));
  }, 8000);
}

export async function autoCuraLid(inbox: Inbox, contact: Contact, chatId: string, phoneFormatted: string, accountId: number) {
  try {
    const service = new WahaService(inbox);
    const lidDigits = chatId.split('@')[0];
    let c = contact;
    if (c.phone === `+${lidDigits}`) {
      const r = await service.resolveContact(chatId);
      const real = r?.id ? String(r.id).split('@')[0] : null;
      if (real && real !== lidDigits) {
        const updates: Partial<Contact> = { phone: `+${real}` };
        if (c.name === phoneFormatted) {
          let saved = r?.name || null;
          if (saved === r?.number) saved = null;
          updates.name = saved || r?.pushname || updates.phone!;
        }
        c = await updateContact(c, updates);
      }
    }
    let match = await findByAnyPhone(accountId, c.phone);
    // celular BR com e sem o 9 (o WhatsApp às vezes devolve o número antigo, sem o 9)
    const d = String(c.phone || '').replace(/\D/g, '');
    if ((!match || match.id === c.id) && d.startsWith('55')) {
      const alt = d.length === 13 && d[4] === '9' ? d.slice(0, 4) + d.slice(5) : d.length === 12 ? d.slice(0, 4) + '9' + d.slice(4) : null;
      if (alt) match = await findByAnyPhone(accountId, `+${alt}`);
    }
    if (match && match.id !== c.id) {
      // já existe o cadastro de verdade (ex: do Jueri): move a conversa pra ele e apaga o duplicado
      if (match.jid !== chatId) {
        await db.update(contacts).set({ jid: null }).where(eq(contacts.id, c.id));
        await updateContact(match, { jid: chatId });
      }
      await juntarCadastros(c.id, match.id);
    }
  } catch (e) {
    console.error(`Failed to re-resolve/merge lid contact (Waha) for ${chatId}:`, (e as Error).message);
  }
}

/**
 * Junta o cadastro duplicado (do @lid) no cadastro certo: mesmo número (caixa) nos dois = 2 conversas
 * da mesma cliente → mensagens vão pra conversa do cadastro certo e a vazia é apagada (caso Maria
 * Carolina: "Iniciar conversa" tinha criado a 2ª); conversa em outra caixa só muda de dono.
 */
async function juntarCadastros(duplicadoId: number, certoId: number) {
  const doLid = await db.select().from(conversations).where(eq(conversations.contactId, duplicadoId));
  for (const conv of doLid) {
    const [destino] = conv.inboxId == null ? [] : await db.select().from(conversations)
      .where(and(eq(conversations.contactId, certoId), eq(conversations.inboxId, conv.inboxId))).limit(1);
    if (destino) {
      await db.update(messages).set({ conversationId: destino.id }).where(eq(messages.conversationId, conv.id));
      const ultima = conv.lastActivityAt ?? conv.createdAt;
      if (ultima && (!destino.lastActivityAt || ultima > destino.lastActivityAt)) {
        await db.update(conversations).set({ lastActivityAt: ultima }).where(eq(conversations.id, destino.id));
      }
      await deleteConversationCascade(conv.id);
    } else {
      await db.update(conversations).set({ contactId: certoId }).where(eq(conversations.id, conv.id));
    }
  }
  // o que a equipe fez no duplicado (anotação, tarefa, card de funil) passa pro cadastro certo antes de apagar
  await db.execute(sql`UPDATE notes SET contact_id = ${certoId} WHERE contact_id = ${duplicadoId}`);
  // tarefa pendente do mesmo tipo que o cadastro certo já tem = repetida (só 1 pendente por tipo): fica a do certo
  await db.execute(sql`UPDATE tarefas t SET contact_id = ${certoId} WHERE t.contact_id = ${duplicadoId}
    AND NOT (t.status = 'pendente' AND EXISTS (SELECT 1 FROM tarefas x WHERE x.contact_id = ${certoId} AND x.status = 'pendente' AND x.tipo = t.tipo))`);
  await db.execute(sql`UPDATE pipeline_cards p SET contact_id = ${certoId} WHERE p.contact_id = ${duplicadoId}
    AND NOT EXISTS (SELECT 1 FROM pipeline_cards x WHERE x.contact_id = ${certoId} AND x.pipeline_id = p.pipeline_id)`);
  await deleteContactCascade(duplicadoId);
}

/** contact.destroy com os dependent: :destroy da v1 (conversas já movidas antes). */
export async function deleteContactCascade(contactId: number) {
  const tables = ['notes', 'pipeline_cards', 'reseller_phones', 'tarefas', 'contact_tags', 'contact_audit_events', 'flow_runs'];
  const convIds = (await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.contactId, contactId))).map(r => r.id);
  for (const id of convIds) await deleteConversationCascade(id);
  await db.execute(sql`DELETE FROM lifecycle_events WHERE contact_id = ${contactId}`);
  await db.execute(sql`DELETE FROM pedidos WHERE contact_id = ${contactId}`);
  for (const t of tables) await db.execute(sql`DELETE FROM ${sql.identifier(t)} WHERE contact_id = ${contactId}`);
  await db.execute(sql`UPDATE agendamentos SET contact_id = NULL WHERE contact_id = ${contactId}`);
  await db.execute(sql`UPDATE jueri_activities SET contact_id = NULL WHERE contact_id = ${contactId}`);
  await db.delete(contacts).where(eq(contacts.id, contactId));
}

/** conversation.destroy! — mensagens, agendadas, etiquetas e execuções de fluxo vão junto. */
export async function deleteConversationCascade(conversationId: number) {
  await db.execute(sql`DELETE FROM flow_runs WHERE conversation_id = ${conversationId}`);
  await db.execute(sql`DELETE FROM scheduled_messages WHERE conversation_id = ${conversationId}`);
  await db.execute(sql`DELETE FROM conversation_tags WHERE conversation_id = ${conversationId}`);
  await db.execute(sql`DELETE FROM messages WHERE conversation_id = ${conversationId}`);
  await db.execute(sql`DELETE FROM conversations WHERE id = ${conversationId}`);
}

async function findByJid(accountId: number, jid: string): Promise<Contact | null> {
  const [c] = await db.select().from(contacts).where(and(eq(contacts.accountId, accountId), eq(contacts.jid, jid))).limit(1);
  return c ?? null;
}

async function messageExists(sourceId: string) {
  const [m] = await db.select({ id: messages.id }).from(messages).where(eq(messages.sourceId, sourceId)).limit(1);
  return !!m;
}

/**
 * already_imported? da v1: mesmo envio tem ids diferentes ao vivo (@c.us) e no histórico (@lid),
 * então compara também pelo 3º pedaço (id real da mensagem), e por texto ±3min pro que o CRM
 * mandou sem receber o id da WAHA.
 */
export async function alreadyImported(inbox: Inbox, payload: WahaPayload): Promise<boolean> {
  const sourceId = String(payload.id ?? '');
  if (await messageExists(sourceId)) return true;
  const key = sourceId.split('_')[2] ?? '';
  if (key.length >= 10) {
    const k = likeEscape(key);
    const [m] = await db.select({ id: messages.id }).from(messages).where(and(
      eq(messages.accountId, inbox.accountId!),
      sql`(${messages.sourceId} LIKE ${'%\\_' + k} OR ${messages.sourceId} LIKE ${'%\\_' + k + '\\_%'})`)).limit(1);
    if (m) return true;
  }
  if (payload.fromMe && payload.body && Number(payload.timestamp) > 0) {
    const sentAt = Number(payload.timestamp) * 1000;
    const [m] = await db.select({ id: messages.id, status: messages.status, sourceId: messages.sourceId }).from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(and(eq(conversations.inboxId, inbox.id), eq(messages.senderType, 'User'), inArray(messages.text, [String(payload.body), String(payload.body).replace(/^\*[^*\n]+:\*\n/, '')]),
        gte(messages.createdAt, new Date(sentAt - 180000)), lte(messages.createdAt, new Date(sentAt + 180000)))).limit(1);
    if (m) {
      // ficou "Não enviada" no CRM mas o WhatsApp mandou (eco/histórico provam): conserta pra enviada
      if (m.status === messageStatusValue('failed') && !m.sourceId && sourceId) {
        await db.update(messages).set({ status: messageStatusValue('sent'), sourceId }).where(eq(messages.id, m.id));
        void rebroadcast(m.id).catch(() => {});
      }
      return true;
    }
  }
  return false;
}

async function attachHistoricalMedia(service: WahaService, record: Message, payload: WahaPayload) {
  const media = isObj(payload.media) ? payload.media : null;
  let attached = false;
  if (payload.hasMedia && media?.url) {
    const data = await service.downloadMedia(media.url, 20000);
    if (data) {
      const mimetype = media.mimetype || 'application/octet-stream';
      const ext = mimetype.split('/').pop()?.split(';')[0] || 'bin';
      await attach('Message', record.id, 'attachment', data, media.filename || `${String(record.sourceId).split('_')[2]}.${ext}`, mimetype);
      attached = true;
    }
  }
  if (!record.text) {
    const t = attached ? '📎 Anexo recebido' : (payload.hasMedia ? '📎 Arquivo não pôde ser baixado' : '📎 Arquivo não suportado ou vazio');
    await db.update(messages).set({ text: t }).where(eq(messages.id, record.id));
  }
}

/**
 * Faxina dos contatos que ficaram salvos com o código de privacidade (@lid) no lugar do telefone
 * (+23…, "+89…": antes de 5fac19f o motor GOWS não traduzia). Traduz pelo número da conversa
 * mais recente e junta com o cadastro certo, se existir. Roda ao subir e a cada 30 min.
 */
export async function curarLidsPendentes(limite = 200) {
  const rows = await db.execute(sql`
    SELECT c.id AS contact_id, c.account_id, c.jid, c.phone,
      (SELECT cv.inbox_id FROM conversations cv JOIN inboxes i ON i.id = cv.inbox_id AND i.provider = 'waha'
        WHERE cv.contact_id = c.id ORDER BY cv.last_activity_at DESC NULLS LAST, cv.id DESC LIMIT 1) AS inbox_id
    FROM contacts c
    WHERE c.jid LIKE '%@lid' AND c.phone = '+' || split_part(c.jid, '@', 1)
    LIMIT ${limite}`);
  let curados = 0;
  for (const r of ((rows as any).rows ?? rows) as any[]) {
    if (!r.inbox_id) continue;
    const [inbox] = await db.select().from(inboxes).where(eq(inboxes.id, Number(r.inbox_id))).limit(1);
    const [contact] = await db.select().from(contacts).where(eq(contacts.id, Number(r.contact_id))).limit(1);
    if (!inbox || !contact) continue;
    await autoCuraLid(inbox as Inbox, contact, String(r.jid), String(r.phone), Number(r.account_id));
    const [depois] = await db.select({ phone: contacts.phone }).from(contacts).where(eq(contacts.id, contact.id)).limit(1);
    if (!depois || depois.phone !== r.phone) curados++;
  }
  // pela metade: o cadastro certo já ficou com o @lid, mas o duplicado (mesmo telefone, sem jid,
  // sem Jueri) não foi apagado → termina de juntar
  const pendentes = await db.execute(sql`
    SELECT d.id AS dup_id, m.id AS certo_id FROM contacts m
    JOIN contacts d ON d.account_id = m.account_id AND d.id <> m.id AND d.phone = m.phone
    WHERE m.jid LIKE '%@lid' AND d.jid IS NULL AND d.id_jueri IS NULL AND coalesce(d.status, '') <> 'grupo'
    LIMIT ${limite}`);
  for (const r of ((pendentes as any).rows ?? pendentes) as any[]) {
    try { await juntarCadastros(Number(r.dup_id), Number(r.certo_id)); curados++; }
    catch (e) { console.error('[LID] juntar', r.dup_id, '→', r.certo_id, (e as Error).message); }
  }
  if (curados) console.log(`[LID] ${curados} contato(s) com código de privacidade corrigido(s)`);
  return curados;
}

-- Resposta citada do WhatsApp (cliente responde "em cima" de uma mensagem): guarda o trecho citado
-- { key, message_id, from_me, body, media } pra conversa mostrar a qual mensagem ela respondeu.
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "reply_to" jsonb;

import { useState } from 'react'

/**
 * Foto de uma mensagem. Bel (14/12): disparo "atacado" com foto aparecia "só com o texto" na conversa —
 * no banco e no WhatsApp a foto estava certa; o <img> falhou ao carregar e o navegador mostrava só um
 * ícone quebrado minúsculo. Agora: tenta de novo sozinho (2x) e, se ainda falhar, mostra um aviso
 * claro com link pra abrir a foto, em vez de sumir.
 */
export default function ImagemAnexo({ url, onLoad }: { url: string; onLoad?: () => void }) {
  const [tentativa, setTentativa] = useState(0)
  const [falhou, setFalhou] = useState(false)
  const src = tentativa ? `${url}${url.includes('?') ? '&' : '?'}t=${tentativa}` : url

  if (falhou) {
    return (
      <span style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', border: '1px dashed currentColor', borderRadius: 3, marginBottom: 6, fontSize: 13 }}>
        📷 Foto não carregou —
        <a href={url} target="_blank" rel="noreferrer" style={{ color: 'inherit', fontWeight: 700 }}>abrir</a>
        <button onClick={() => { setFalhou(false); setTentativa(t => t + 1) }} style={{ border: 'none', background: 'none', color: 'inherit', textDecoration: 'underline', cursor: 'pointer', padding: 0, fontSize: 13 }}>tentar de novo</button>
      </span>
    )
  }
  return (
    <a href={url} target="_blank" rel="noreferrer" style={{ display: 'block', marginBottom: 6 }}>
      <img
        key={src}
        src={src}
        alt="📷 Foto"
        onLoad={onLoad}
        onError={() => {
          if (tentativa < 2) setTimeout(() => setTentativa(t => t + 1), 1500 * (tentativa + 1))
          else setFalhou(true)
        }}
        style={{ display: 'block', maxWidth: 260, maxHeight: 320, minWidth: 80, minHeight: 60, borderRadius: 4, objectFit: 'cover', cursor: 'zoom-in', background: 'rgba(0,0,0,0.06)' }}
      />
    </a>
  )
}

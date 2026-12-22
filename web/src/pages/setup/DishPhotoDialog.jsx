import { useState } from 'react';
import { api, put } from '../../api.js';
import { Dialog, useAct, useApp } from '../../ui.jsx';
import { photoUrl } from '../guest/look.jsx';

/** Crops to a square and shrinks, so a phone photo of several MB becomes a small JPEG. */
async function shrink(file) {
  const img = await createImageBitmap(file).catch(() => { throw new Error('This file is not a photo the browser can open'); });
  const side = Math.min(img.width, img.height);
  const size = Math.min(720, side);
  const canvas = Object.assign(document.createElement('canvas'), { width: size, height: size });
  const g = canvas.getContext('2d');
  // JPEG has no transparency, so a cut-out photo gets a white background.
  g.fillStyle = '#fff';
  g.fillRect(0, 0, size, size);
  g.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
  for (const quality of [0.82, 0.68, 0.5, 0.35]) {
    const url = canvas.toDataURL('image/jpeg', quality);
    if (url.length < 270000) return url;
  }
  throw new Error('This photo is too detailed to shrink. Try another one.');
}

export default function DishPhotoDialog({ item, reload, onClose }) {
  const { toast } = useApp();
  const [act, busy] = useAct();
  const [url, setUrl] = useState(null);
  const src = url || (item.photo && photoUrl(item.photo));
  const done = (text) => { toast(text); reload(); onClose(); };
  return (
    <Dialog title={`Photo of ${item.name}`} onClose={onClose}>
      <p className="mute">Guests see this on the table QR and website menus. It is cropped to a square.</p>
      {src && <img src={src} alt={`${item.name}, as guests see it`} style={{ width: 220, maxWidth: '100%', aspectRatio: 1, objectFit: 'cover', borderRadius: 16, justifySelf: 'center' }} />}
      <label className="field"><span>Choose a photo</span><input type="file" accept="image/*" onChange={(e) => { const file = e.target.files[0]; if (file) act(async () => setUrl(await shrink(file))); }} /></label>
      <div className="row end">
        {item.photo && <button type="button" className="danger" disabled={busy} onClick={() => act(async () => { await api('DELETE', `/items/${item._id}/photo`); done('Photo removed'); })}>Remove photo</button>}
        <button type="button" className="primary" disabled={busy || !url} onClick={() => act(async () => { await put(`/items/${item._id}/photo`, { data: url.split(',')[1] }); done('Photo saved'); })}>Save photo</button>
      </div>
    </Dialog>
  );
}

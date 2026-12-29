// Étiquette de Shiplayer, avec le logo de la boutique et un bandeau « fragile ».
// Les morceaux d'origine (adresse, montant, code-barres, zone) sont repris tels quels, jamais redessinés.
const { PDFDocument, PDFRawStream, PDFArray, decodePDFRawStream, rgb } = require('pdf-lib');
const ART = require('./label-art');

const W = 283.46, H = 425.2; // 100 × 150 mm
const HEAD = 380.5;          // au-dessus : logo Shiplayer à gauche, code de zone à droite

function textOf(page) {
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map(ref => page.doc.context.lookup(ref)) : [contents];
  return streams.map(s => s instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(s).decode()).toString('latin1') : '').join('\n');
}

// Shiplayer peut changer son étiquette un jour : on ne touche qu'à celle qu'on connaît.
function known(page, text) {
  const { width, height } = page.getSize();
  const at = [...text.matchAll(/1 0 0 1 ([\d.]+) ([\d.]+) Tm/g)].map(m => ({ x: Number(m[1]), y: Number(m[2]) }));
  // Le cadre du paiement : grand pour « à encaisser », plus bas pour un colis déjà payé
  const pay = /11\.33858 ([\d.]+) 260\.7874 ([\d.]+) re S/.exec(text), payTop = pay ? Number(pay[1]) + Number(pay[2]) + 1.8 : 0;
  const zone = at.filter(p => p.y > HEAD && p.x > 190);
  const ok = Math.abs(width - W) < 1 && Math.abs(height - H) < 1 && text.includes('11.33858 376.4409 260.7874 3.401575 re') &&
    payTop > 160 && payTop < 230 && zone.length === 1;
  return ok ? { zoneX: zone[0].x, low: Math.min(...at.filter(p => p.y > payTop && p.y < HEAD).map(p => p.y)), payTop } : null;
}

async function brand(original, { fragile } = {}) {
  const src = await PDFDocument.load(original), page = src.getPage(0);
  const found = src.getPageCount() === 1 && known(page, textOf(page));
  if (!found) return original;

  const doc = await PDFDocument.create(), out = doc.addPage([W, H]);
  const put = async (box, x, y) => out.drawPage(await doc.embedPage(page, box), { x, y });
  const art = async (name, x, y, width, height) => out.drawImage(await doc.embedPng(Buffer.from(ART[name], 'base64')), { x, y, width, height });

  await put({ left: 0, bottom: 0, right: W, top: HEAD }, 0, 0);
  await put({ left: 0, bottom: HEAD, right: 124, top: H }, 0, HEAD);
  // Code de zone : le transporteur trie avec, il passe au milieu dans un cadre
  const zone = { left: found.zoneX - 5, bottom: 384, right: 273, top: 409 }, zoneW = zone.right - zone.left;
  const mid = 153.5;
  await put(zone, mid - zoneW / 2, 384.5);
  out.drawRectangle({ x: mid - zoneW / 2, y: 384.5, width: zoneW, height: 25, borderWidth: 1.2, borderColor: rgb(.043, .075, .169) });
  await art('logo', 185, 384, 87, 26);

  // Le bandeau prend la place libre sous le contenu, qui dépend de la longueur de l'adresse
  const room = found.low - 5 - (found.payTop + 4), scale = Math.min(1, room / 28), wide = fragile && scale >= .6;
  if (wide) {
    const h = 28 * scale, w = 260 * scale;
    await art('fragile', (W - w) / 2, found.payTop + 4 + (room - h) / 2, w, h);
  }
  // Sans place au milieu, « fragile » prend celle du remerciement, en bas
  await art(fragile && !wide ? 'small' : 'thanks', 206, 9.5, 66, 36);
  doc.setTitle('ShriShop');
  return Buffer.from(await doc.save());
}

module.exports = { brand };

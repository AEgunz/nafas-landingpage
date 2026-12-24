// Fichier Excel « modele-import-shiplayer » : mêmes colonnes, dans le même ordre, tout en texte.
// Un .xlsx est un zip de fichiers XML ; il est écrit ici sans compression, donc sans dépendance.
const zlib = require('zlib');

const COLUMNS = [
  ['nom_complet', 24], ['telephone', 15], ['ville', 14], ['adresse_complete', 34], ['montant_mad', 13], ['paiement', 11],
  ['contenu (optionnel)', 26], ['remarques (optionnel)', 26], ['commande (optionnel)', 20], ['poids_kg (optionnel)', 20],
  ['longueur_cm (optionnel)', 22], ['largeur_cm (optionnel)', 22], ['hauteur_cm (optionnel)', 22],
  ['fragile (optionnel)', 18], ['ouverture (optionnel)', 20]
];

const xml = v => String(v == null ? '' : v)
  .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006';

function sheet(rows) {
  const line = (cells, r, style) => `<row r="${r}">` + cells.map((v, i) =>
    `<c r="${String.fromCharCode(65 + i)}${r}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(v)}</t></is></c>`).join('') + '</row>';
  return `${HEAD}<worksheet xmlns="${MAIN}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<cols>${COLUMNS.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c[1]}" customWidth="1"/>`).join('')}</cols>` +
    `<sheetData>${line(COLUMNS.map(c => c[0]), 1, 1)}${rows.map((r, i) => line(r, i + 2, 2)).join('')}</sheetData></worksheet>`;
}

function zip(files) {
  const parts = [], index = [];
  let at = 0;
  for (const [name, text] of files) {
    const n = Buffer.from(name), data = Buffer.from(text), crc = zlib.crc32(data);
    const info = Buffer.alloc(26); // version, options, méthode 0, heure, date (1/1/1980), crc, tailles, longueur du nom
    info.writeUInt16LE(20, 0); info.writeUInt16LE(0x0800, 2); info.writeUInt16LE(0x21, 8);
    info.writeUInt32LE(crc, 10); info.writeUInt32LE(data.length, 14); info.writeUInt32LE(data.length, 18); info.writeUInt16LE(n.length, 22);
    const end = Buffer.alloc(14);
    end.writeUInt32LE(at, 10);
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), info, n, data);
    index.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), info, end, n);
    at += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(index), tail = Buffer.alloc(22);
  tail.write('PK\x05\x06', 'latin1');
  tail.writeUInt16LE(files.length, 8); tail.writeUInt16LE(files.length, 10);
  tail.writeUInt32LE(dir.length, 12); tail.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, dir, tail]);
}

module.exports = function ordersFile(rows) {
  return zip([
    ['[Content_Types].xml', `${HEAD}<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ['_rels/.rels', `${HEAD}<Relationships xmlns="${PKG}/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="Commandes" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${HEAD}<Relationships xmlns="${PKG}/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', `${HEAD}<styleSheet xmlns="${MAIN}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF2563FF"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`],
    ['xl/worksheets/sheet1.xml', sheet(rows)]
  ]);
};

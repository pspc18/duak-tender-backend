const fs = require('fs');
const c = fs.readFileSync('C:/Users/pspc1/.gemini/antigravity/brain/e82cf930-e1d0-49e8-963f-816c5ec4e8ed/.system_generated/logs/chunks/transcript_full/00000773.jsonl', 'utf8');

const lastRowMarker = '524,BHARATPUR,SWM,KDR,CKB,SHIWAR CITY,210832024584,bansi lal,bhur ji yadav,,9928454836,,,SHIWAR,,,YES,,';
const endPos = c.lastIndexOf(lastRowMarker);
console.log('endPos:', endPos);

const firstRowMarker = '1,BHARATPUR,SWM,KDR,CKB,SARSOP,210832018946';
const startPos = c.lastIndexOf(firstRowMarker, endPos);
console.log('startPos:', startPos);

if (startPos !== -1 && endPos !== -1) {
  const data = c.slice(startPos, endPos + lastRowMarker.length);
  const unescaped = data.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
  fs.writeFileSync('C:/Duak/backend/scripts/source_leads_data.csv', unescaped, 'utf8');
  console.log('Saved source_leads_data.csv! Length:', unescaped.length);
  const rows = unescaped.split('\n').map(r => r.trim()).filter(Boolean);
  console.log('Total extracted rows count:', rows.length);
  console.log('First row:', rows[0]);
  console.log('Second row:', rows[1]);
  console.log('523rd row:', rows[522]);
  console.log('524th row:', rows[rows.length - 1]);
}

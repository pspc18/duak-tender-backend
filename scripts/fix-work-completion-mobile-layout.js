const fs = require('fs');
const path = require('path');
const PizZip = require('pizzip');

const templatePath = path.resolve(
  __dirname,
  '../resources/document-templates/work_completion_report.docx',
);
const zip = new PizZip(fs.readFileSync(templatePath, 'binary'));
const documentFile = zip.file('word/document.xml');
let xml = documentFile.asText();

const addressToken = '{address}';
const mobileToken = '{mobile}';
const addressIndex = xml.indexOf(addressToken);
const mobileIndex = xml.indexOf(mobileToken);

if (addressIndex < 0 || mobileIndex < 0) {
  throw new Error('The work completion template is missing address or mobile placeholders');
}

const addressCellEnd = xml.indexOf('</w:tc>', addressIndex);
if (mobileIndex > addressIndex && mobileIndex < addressCellEnd) {
  console.log('Work completion mobile layout is already fixed');
  process.exit(0);
}

const mobileParagraphStart = xml.lastIndexOf('<w:p>', mobileIndex);
const mobileParagraphEnd = xml.indexOf('</w:p>', mobileIndex) + '</w:p>'.length;
if (mobileParagraphStart < 0 || mobileParagraphEnd <= mobileParagraphStart) {
  throw new Error('Unable to locate the mobile paragraph in the work completion template');
}

const mobileParagraph = xml
  .slice(mobileParagraphStart, mobileParagraphEnd)
  .replace('w:right="3268"', 'w:right="0"');

xml = `${xml.slice(0, mobileParagraphStart)}<w:p/>${xml.slice(mobileParagraphEnd)}`;

const updatedAddressIndex = xml.indexOf(addressToken);
const addressParagraphEnd = xml.indexOf('</w:p>', updatedAddressIndex) + '</w:p>'.length;
xml = `${xml.slice(0, addressParagraphEnd)}${mobileParagraph}${xml.slice(addressParagraphEnd)}`;

zip.file('word/document.xml', xml);
fs.writeFileSync(templatePath, zip.generate({ type: 'nodebuffer' }));
console.log('Moved the mobile number above the signature row in work_completion_report.docx');

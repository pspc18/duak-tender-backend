const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { pathToFileURL } = require('url');
const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const { getSolarPvModuleQuantity } = require('./quotationRules');
const { ensureFontsInstalled, cleanProfileSlot } = require('./fontManager');

// Auto-ensure Roboto and bundled fonts are registered on startup
ensureFontsInstalled().catch((err) => {
  console.warn('[RemotePdfService] Font initialization notice:', err.message);
});

const execFileAsync = promisify(execFile);
const TEMPLATE_ROOT = path.resolve(__dirname, '../../resources/document-templates');
const LIBREOFFICE_CANDIDATES = [
  process.env.LIBREOFFICE_PATH,
  'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
  'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
  '/usr/bin/libreoffice',
  '/usr/bin/soffice',
  '/usr/local/bin/libreoffice',
].filter(Boolean);

// In-memory template cache to avoid reading from disk repeatedly
const templateCache = new Map();

function getTemplateBuffer(documentName) {
  const safeName = path.basename(documentName);
  if (!templateCache.has(safeName)) {
    const templatePath = path.join(TEMPLATE_ROOT, safeName);
    if (!fs.existsSync(templatePath)) return null;
    templateCache.set(safeName, fs.readFileSync(templatePath, 'binary'));
  }
  return templateCache.get(safeName);
}

// Persistent profile slot pool for fast concurrency without lock collisions
const NUM_PROFILE_SLOTS = 3;
const profileSlots = Array.from({ length: NUM_PROFILE_SLOTS }, (_, i) => {
  const dir = path.join(os.tmpdir(), `duak-lo-profile-${i}`);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return { id: i, dir, busy: false };
});

const waitingQueue = [];

function acquireProfileSlot() {
  return new Promise((resolve) => {
    const freeSlot = profileSlots.find((s) => !s.busy);
    if (freeSlot) {
      freeSlot.busy = true;
      cleanProfileSlot(freeSlot.dir);
      resolve(freeSlot);
    } else {
      waitingQueue.push(resolve);
    }
  });
}

function releaseProfileSlot(slot) {
  cleanProfileSlot(slot.dir);
  if (waitingQueue.length > 0) {
    const nextResolve = waitingQueue.shift();
    nextResolve(slot);
  } else {
    slot.busy = false;
  }
}

function safeNum(val, decimals = 3) {
  const n = Number(val || 0);
  return n.toFixed(decimals);
}

function formatCapacity(val) {
  const capacity = Number(val);
  if (!Number.isFinite(capacity) || capacity <= 0) {
    throw Object.assign(new Error('Enter and save a valid Approved Capacity before generating quotation'), {
      status: 422,
      code: 'QUOTATION_APPROVED_CAPACITY_REQUIRED',
    });
  }
  return capacity.toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 3 });
}

function formatDocumentDate(value) {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime())
    ? new Date().toLocaleDateString('en-GB').replace(/\//g, '-')
    : date.toLocaleDateString('en-GB').replace(/\//g, '-');
}

function buildDocumentPayload(document, consumer, extra = {}) {
  switch (document) {
    case 'quotation': {
      const approvedCapacity = Number(consumer.approved_capacity);
      const approvedCapacityDisplay = formatCapacity(approvedCapacity);
      const isHigh = approvedCapacity >= 2;
      const offerNo = consumer.offer_no || `DUAK/OFFER/${new Date().getFullYear()}/${consumer.id}`;
      return {
        document_name: isHigh ? 'quotation_high_dynamic.docx' : 'quotation_dynamic.docx',
        client_name: String(consumer.name || '').toUpperCase(),
        title: consumer.gender === 'female' ? 'Mrs' : 'Mr',
        offer_no: offerNo,
        gender: consumer.gender || 'male',
        date: new Date().toLocaleDateString('en-GB').replace(/\//g, '-'),
        mobile: consumer.phone || '',
        jan_samarath_id: consumer.jan_samarth_id || '',
        jan_smarth_id: consumer.jan_samarth_id || '',
        consumer_no: consumer.consumer_no || '',
        account_number: consumer.application_number || '',
        application_number: consumer.application_number || '',
        address: consumer.address || '',
        zip: consumer.zip_code || '',
        project_cost: Number(consumer.project_cost || 0).toLocaleString('en-IN'),
        approved_capacity: approvedCapacityDisplay,
        capacity: approvedCapacityDisplay,
        pv_quantity: getSolarPvModuleQuantity(approvedCapacity),
        state: consumer.state_name || '',
        city: consumer.city_name || '',
        district: consumer.district_name || ''
      };
    }

    case 'application_acknowledgement':
      return {
        document_name: 'application_acknowledgement.docx',
        application_number: consumer.application_number || '',
        date: consumer.feasibility_approval_date ? new Date(consumer.feasibility_approval_date).toLocaleDateString('en-GB').replace(/\//g, '-') : '',
        client_name: consumer.name || '',
        mobile: consumer.phone || '',
        email: consumer.email || '',
        consumer_no: consumer.consumer_no || '',
        category: 'Residential',
        sanctioned_load: `${safeNum(consumer.sanctioned_load)} kW`,
        applied_capacity: safeNum(consumer.support_capacity || consumer.applied_capacity),
        existing_capacity: '0.000',
        total_capacity: safeNum(consumer.support_capacity || consumer.applied_capacity),
        state: consumer.state_name || '',
        district: consumer.district_name || '',
        zip: consumer.zip_code || '',
        discom: consumer.discom_name || '',
        address: consumer.address || ''
      };

    case 'net_metering_agreement': {
      const fDate = consumer.feasibility_approval_date ? new Date(consumer.feasibility_approval_date) : new Date();
      return {
        document_name: 'net_metering_agreement.docx',
        application_number: consumer.application_number || '',
        date: fDate.toLocaleDateString('en-GB').replace(/\//g, '-'),
        day: String(fDate.getDate()),
        month: fDate.toLocaleString('default', { month: 'long' }),
        year: String(fDate.getFullYear()),
        client_name: String(consumer.name || '').toUpperCase(),
        mobile: consumer.phone || '',
        consumer_no: consumer.consumer_no || '',
        applied_capacity: safeNum(consumer.support_capacity || consumer.applied_capacity).replace(/\.?0+$/, ''),
        state: consumer.state_name || '',
        district: consumer.district_name || '',
        zip: consumer.zip_code || '',
        discom: consumer.discom_name || '',
        discom_id: consumer.discom_id || '',
        discom_administrator: consumer.discom_administrator || 'DISCOM Administrator',
        address: String(consumer.address || '').toUpperCase()
      };
    }

    case 'feasibility_document':
      return {
        document_name: 'feasibility_document.docx',
        application_number: consumer.application_number || '',
        date: consumer.feasibility_approval_date ? new Date(consumer.feasibility_approval_date).toLocaleDateString('en-GB').replace(/\//g, '-') : '',
        client_name: String(consumer.name || '').toUpperCase(),
        mobile: consumer.phone || '',
        email: consumer.email || '',
        consumer_no: consumer.consumer_no || '',
        category: 'Residential',
        sanctioned_load: `${safeNum(consumer.sanctioned_load)} kW`,
        applied_capacity: safeNum(consumer.support_capacity || consumer.applied_capacity),
        total_capacity: safeNum(consumer.support_capacity || consumer.applied_capacity),
        approved_capacity: safeNum(consumer.approved_capacity),
        state: consumer.state_name || '',
        district: consumer.district_name || '',
        zip: consumer.zip_code || '',
        discom: consumer.discom_name || '',
        address: consumer.address || '',
        sub_division: consumer.sub_division || ''
      };

    case 'feasibility_report':
      return {
        document_name: 'feasibility_report.docx',
        offer_no: consumer.offer_no || `DUAK/FR/${consumer.id}`,
        application_number: consumer.application_number || '',
        date: consumer.feasibility_approval_date ? new Date(consumer.feasibility_approval_date).toLocaleDateString('en-GB').replace(/\//g, '-') : '',
        client_name: String(consumer.name || '').toUpperCase(),
        consumer_no: consumer.consumer_no || '',
        loan_bank_name: consumer.jan_samarth_bank || '',
        applied_capacity: safeNum(consumer.support_capacity || consumer.applied_capacity),
        installed_capacity: safeNum(consumer.approved_capacity),
        place: consumer.district_name || '',
        jan_samarth_id: consumer.jan_samarth_id || '',
        sub_division: (consumer.sub_division || '').replace(/aen/i, '').trim(),
        sub_district: consumer.sub_district || '',
        sub_disrict: consumer.sub_district || '',
        state: consumer.state_name || '',
        district: consumer.district_name || '',
        zip: consumer.zip_code || '',
        discom_user_id: consumer.discom_user_id || '',
        discom: consumer.discom_name || '',
        address: consumer.address || ''
      };

    case 'testing_of_net_meter':
      return {
        document_name: 'testing_of_net_meter.docx',
        client_name: String(consumer.name || '').toUpperCase(),
        mobile: consumer.phone || '',
        consumer_no: consumer.consumer_no || '',
        date: formatDocumentDate(),
        sub_division: consumer.sub_division || '',
        district: consumer.district_name || '',
        net_meter_no: consumer.net_meter_no || '',
        net_phase: consumer.net_phase || '',
        net_make_of: consumer.net_make_of || '',
      };

    case 'testing_of_solar_meter':
      return {
        document_name: 'testing_of_solar_meter.docx',
        client_name: String(consumer.name || '').toUpperCase(),
        mobile: consumer.phone || '',
        consumer_no: consumer.consumer_no || '',
        date: formatDocumentDate(),
        sub_division: consumer.sub_division || '',
        district: consumer.district_name || '',
        solar_meter_no: consumer.solar_meter_no || '',
        solar_phase: consumer.solar_phase || '',
        solar_make_of: consumer.solar_make_of || '',
      };

    case 'project_commissioning_certificate':
    case 'work_completion_report': {
      const installationDate = formatDocumentDate(
        consumer.installation_date || consumer.date_of_installation,
      );
      return {
        document_name: 'work_completion_report.docx',
        date: formatDocumentDate(),
        application_no: consumer.application_number || '',
        application_number: consumer.application_number || '',
        client_name: String(consumer.name || '').toUpperCase(),
        mobile: consumer.phone || '',
        consumer_no: consumer.consumer_no || '',
        place: consumer.district_name || '',
        sub_division: consumer.sub_division || '',
        state: consumer.state_name || '',
        district: consumer.district_name || '',
        zip: consumer.zip_code || '',
        address: consumer.address || '',
        discom: consumer.discom_name || '',
        approved_capacity: safeNum(consumer.approved_capacity || consumer.applied_capacity, 2),
        support_capacity: safeNum(consumer.support_capacity || consumer.applied_capacity, 2),
        sanctioned_load: safeNum(consumer.sanctioned_load, 2),
        date_of_installation: installationDate,
        pv_manufacturer: consumer.pv_manufacturer || '',
        pv_capacity: safeNum(consumer.pv_capacity, 2),
        pv_quantity: consumer.pv_quantity ?? '',
        pv_total_capacity: safeNum(consumer.pv_total_capacity, 2),
        in_manufacturer: consumer.inverter_manufacturer || '',
        in_capacity: safeNum(consumer.inverter_capacity, 2),
        in_quantity: consumer.inverter_quantity ?? '',
        in_total_capacity: safeNum(consumer.inverter_total_capacity, 2),
        in_date_of_installation: installationDate,
        pv_date_of_installation: installationDate,
        net_meter_no: consumer.net_meter_no || '',
        solar_meter_no: consumer.solar_meter_no || '',
        net_phase: consumer.net_phase || '',
        solar_phase: consumer.solar_phase || '',
        net_make_of: consumer.net_make_of || '',
        solar_make_of: consumer.solar_make_of || '',
        meter_no: consumer.net_meter_no || '',
        phase: consumer.net_phase || '',
        make: consumer.net_make_of || '',
        make_of: consumer.net_make_of || '',
        discom_id: consumer.discom_user_id || 'N/A',
        inverter_serial_no: consumer.inverter_serial_no || '',
      };
    }

    default:
      return {
        document_name: `${document}.docx`,
        client_name: String(consumer.name || '').toUpperCase(),
        mobile: consumer.phone || '',
        consumer_no: consumer.consumer_no || '',
        application_number: consumer.application_number || '',
        date: new Date().toLocaleDateString('en-GB').replace(/\//g, '-'),
        state: consumer.state_name || '',
        district: consumer.district_name || '',
        address: consumer.address || ''
      };
  }
}

function findLibreOffice() {
  const executable = LIBREOFFICE_CANDIDATES.find(candidate => fs.existsSync(candidate));
  if (executable) return executable;
  return process.platform === 'win32' ? 'soffice.exe' : 'libreoffice';
}

async function renderDocxTemplateToPdf(documentName, data) {
  const safeDocumentName = path.basename(documentName);
  const templateBinary = getTemplateBuffer(safeDocumentName);
  if (!templateBinary) {
    throw Object.assign(new Error(`The ${safeDocumentName} document template is missing on the server`), {
      status: 503,
      code: 'PDF_TEMPLATE_MISSING',
    });
  }

  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'duak-pdf-'));
  const docxPath = path.join(tempRoot, `${path.parse(safeDocumentName).name}.docx`);
  const pdfPath = path.join(tempRoot, `${path.parse(safeDocumentName).name}.pdf`);

  const slot = await acquireProfileSlot();

  try {
    const zip = new PizZip(templateBinary);
    const document = new Docxtemplater(zip, {
      paragraphLoop: true,
      linebreaks: true,
      nullGetter: () => '',
    });
    const templateData = { ...data };
    delete templateData.document_name;
    delete templateData.paper_size;
    document.render(templateData);
    fs.writeFileSync(docxPath, document.getZip().generate({ type: 'nodebuffer' }));

    try {
      await execFileAsync(findLibreOffice(), [
        '--headless',
        '--invisible',
        '--nodefault',
        '--nofirststartwizard',
        '--nolockcheck',
        '--nologo',
        '--norestore',
        `-env:UserInstallation=${pathToFileURL(slot.dir).href}`,
        '--convert-to',
        'pdf',
        '--outdir',
        tempRoot,
        docxPath,
      ], { timeout: 30000, windowsHide: true });
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw Object.assign(new Error('PDF converter is not installed or configured on the server'), {
          status: 503,
          code: 'PDF_ENGINE_UNAVAILABLE',
        });
      }
      if (error.killed || error.code === 'ETIMEDOUT') {
        throw Object.assign(new Error('PDF generation timed out. Please try again'), {
          status: 504,
          code: 'PDF_GENERATION_TIMEOUT',
        });
      }
      throw Object.assign(new Error('The document could not be converted to PDF'), {
        status: 500,
        code: 'PDF_CONVERSION_FAILED',
        cause: error,
      });
    }

    if (!fs.existsSync(pdfPath)) {
      throw Object.assign(new Error('The PDF converter did not produce an output file'), { status: 500, code: 'PDF_OUTPUT_MISSING' });
    }

    return fs.readFileSync(pdfPath);
  } catch (error) {
    if (error.status) throw error;
    if (error.properties?.errors || /template|scopeparser|multi_error/i.test(String(error.name || '') + String(error.message || ''))) {
      throw Object.assign(new Error(`The ${safeDocumentName} template contains invalid placeholders`), {
        status: 500,
        code: 'PDF_TEMPLATE_INVALID',
        cause: error,
      });
    }
    throw Object.assign(new Error('Document generation failed while preparing the PDF'), {
      status: 500,
      code: 'PDF_GENERATION_FAILED',
      cause: error,
    });
  } finally {
    releaseProfileSlot(slot);
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  }
}

async function generateLeadDocument(documentType, leadData, extra = {}) {
  const payload = buildDocumentPayload(documentType, leadData, extra);
  const buffer = await renderDocxTemplateToPdf(payload.document_name, payload);
  const filename = `${documentType}_${leadData.id}_${Date.now()}.pdf`;
  return { buffer, filename, fromRemote: false };
}

// Background pre-warming function called at server startup
async function warmupLibreOffice() {
  try {
    const dummyPayload = {
      client_name: 'WARMUP',
      date: '01-01-2026',
    };
    // Pre-warm each profile slot in background
    for (const slot of profileSlots) {
      const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'duak-lo-warm-'));
      const testDocx = path.join(tempRoot, 'warm.docx');
      const tmplBuf = getTemplateBuffer('application_acknowledgement.docx') || fs.readFileSync(path.join(TEMPLATE_ROOT, 'application_acknowledgement.docx'), 'binary');
      const zip = new PizZip(tmplBuf);
      const doc = new Docxtemplater(zip, { paragraphLoop: true, linebreaks: true });
      doc.render(dummyPayload);
      fs.writeFileSync(testDocx, doc.getZip().generate({ type: 'nodebuffer' }));

      await execFileAsync(findLibreOffice(), [
        '--headless',
        '--invisible',
        '--nodefault',
        '--nofirststartwizard',
        '--nolockcheck',
        '--nologo',
        '--norestore',
        `-env:UserInstallation=${pathToFileURL(slot.dir).href}`,
        '--convert-to',
        'pdf',
        '--outdir',
        tempRoot,
        testDocx,
      ], { timeout: 30000, windowsHide: true }).catch(() => {});

      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
    console.log('[PDF Service] LibreOffice profile pool pre-warmed successfully.');
  } catch (err) {
    console.warn('[PDF Service] Pre-warm note:', err.message);
  }
}

module.exports = {
  buildDocumentPayload,
  generateLeadDocument,
  renderDocxTemplateToPdf,
  warmupLibreOffice,
  TEMPLATE_ROOT,
};

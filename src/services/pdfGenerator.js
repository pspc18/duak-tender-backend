const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const { getSolarPvModuleQuantity } = require('./quotationRules');

function formatCurrency(num) {
  const n = Number(num || 0);
  return 'INR ' + n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

function generateQuotationPdf(data) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 36, bottom: 36, left: 36, right: 36 },
        bufferPages: true,
        autoFirstPage: true
      });

      const buffers = [];
      doc.on('data', buffers.push.bind(buffers));
      doc.on('end', () => resolve(Buffer.concat(buffers)));

      const primaryColor = '#0f3a78';
      const secondaryColor = '#2563eb';
      const darkText = '#1e293b';
      const mutedText = '#64748b';
      const lightBg = '#f8fafc';
      const borderColor = '#cbd5e1';

      const capacity = Number(data.approved_capacity || data.applied_capacity || 3);
      const projectCost = Number(data.project_cost || 0);
      const pmSubsidy = Number(data.pm_subsidy_amount || (capacity <= 2 ? capacity * 30000 : 78000));
      const cmSubsidy = Number(data.cm_subsidy_amount || 0);
      const totalSubsidy = pmSubsidy + cmSubsidy;
      const netPayable = Math.max(0, projectCost - totalSubsidy);

      // ==========================================
      // PAGE 1: PROPOSAL & COMMERCIAL DETAILS
      // ==========================================

      // Top Brand Header Bar
      doc.rect(36, 36, 523, 62).fillAndStroke(lightBg, borderColor);
      
      doc.fillColor(primaryColor).fontSize(16).font('Helvetica-Bold')
         .text('DUAK ENERGY PRIVATE LIMITED', 48, 48);
      doc.fillColor(mutedText).fontSize(8.5).font('Helvetica')
         .text('CIN: U40108CH2023PTC045012 | MNRE & PM Surya Ghar Approved Channel Partner', 48, 68);
      doc.fillColor(secondaryColor).fontSize(8.5).font('Helvetica-Bold')
         .text('Web: www.duakenergy.com | Email: info@duakenergy.com | Support: +91 98765 43210', 48, 80);

      let y = 110;

      // Title & Ref No Box
      doc.rect(36, y, 523, 24).fill(primaryColor);
      doc.fillColor('#ffffff').fontSize(11).font('Helvetica-Bold')
         .text('SOLAR ROOFTOP PROPOSAL & COMMERCIAL QUOTATION', 48, y + 6, { align: 'center', width: 500 });

      y += 32;

      // Meta row (Quote No & Date)
      doc.fillColor(darkText).fontSize(9).font('Helvetica-Bold')
         .text(`Quotation No: DUAK/QTN/${new Date().getFullYear()}/${String(data.id || '1001').padStart(4, '0')}`, 36, y);
      doc.font('Helvetica-Bold')
         .text(`Date: ${new Date().toLocaleDateString('en-GB')}`, 36, y, { align: 'right', width: 523 });

      y += 18;

      // Customer Details Box
      doc.rect(36, y, 523, 94).fillAndStroke(lightBg, borderColor);
      doc.fillColor(primaryColor).fontSize(9.5).font('Helvetica-Bold').text('CUSTOMER & SITE DETAILS', 46, y + 8);
      
      doc.fillColor(darkText).fontSize(8.5).font('Helvetica');
      const leftColX = 46;
      const rightColX = 310;
      let custY = y + 24;

      doc.font('Helvetica-Bold').text('Customer Name: ', leftColX, custY)
         .font('Helvetica').text(String(data.name || 'N/A').toUpperCase(), leftColX + 85, custY);
      doc.font('Helvetica-Bold').text('Consumer No: ', rightColX, custY)
         .font('Helvetica').text(String(data.consumer_no || 'N/A'), rightColX + 80, custY);

      custY += 14;
      doc.font('Helvetica-Bold').text('Mobile No: ', leftColX, custY)
         .font('Helvetica').text(String(data.phone || 'N/A'), leftColX + 85, custY);
      doc.font('Helvetica-Bold').text('Application No: ', rightColX, custY)
         .font('Helvetica').text(String(data.application_number || 'N/A'), rightColX + 80, custY);

      custY += 14;
      doc.font('Helvetica-Bold').text('Jan Samarth ID: ', leftColX, custY)
         .font('Helvetica').text(String(data.jan_samarth_id || 'N/A'), leftColX + 85, custY);
      doc.font('Helvetica-Bold').text('Sanctioned Load: ', rightColX, custY)
         .font('Helvetica').text(`${data.sanctioned_load || capacity} kW`, rightColX + 80, custY);

      custY += 14;
      const fullAddress = [data.address, data.sub_district, data.city_name, data.state_name, data.zip_code].filter(Boolean).join(', ') || 'Site address on record';
      doc.font('Helvetica-Bold').text('Installation Site: ', leftColX, custY)
         .font('Helvetica').text(fullAddress, leftColX + 85, custY, { width: 420, height: 26, ellipsis: true });

      y += 104;

      // Subject
      doc.rect(36, y, 523, 20).fillAndStroke('#eff6ff', '#bfdbfe');
      doc.fillColor(primaryColor).fontSize(8.5).font('Helvetica-Bold')
         .text(`Subject: Detailed Turnkey Commercial Offer for ${capacity} kWp Grid-Interactive Solar Power Plant`, 44, y + 5);

      y += 28;

      // Executive Summary & Commercial Breakdown
      doc.fillColor(darkText).fontSize(8.5).font('Helvetica')
         .text(`Dear Valued Customer,\nThank you for choosing Duak Energy. We are pleased to submit our techno-commercial proposal for the supply, installation, testing, and commissioning of a ${capacity} kWp Grid-Connected Rooftop Solar Photovoltaic Power Plant under PM Surya Ghar Muft Bijli Yojana with state-of-the-art tier-1 equipment and 25-year performance warranty.`, 36, y, { width: 523, lineGap: 3 });

      y += 44;

      // Financial Summary Table
      doc.rect(36, y, 523, 20).fill(primaryColor);
      doc.fillColor('#ffffff').fontSize(9).font('Helvetica-Bold')
         .text('COMMERCIAL OFFER & FINANCIAL BREAKDOWN', 46, y + 6);

      y += 20;

      const financialRows = [
        ['Proposed Solar PV System Capacity', `${capacity} kWp (Grid-Tied Micro/String Inverter)`],
        ['Estimated Annual Solar Energy Generation', `${Math.round(capacity * 1450)} Units (kWh / Year approx.)`],
        ['Total Turnkey Project Cost (Inclusive of GST & Net Metering)', formatCurrency(projectCost)],
        ['PM Surya Ghar Central Govt. Subsidy (Direct DBT to Bank)', `- ${formatCurrency(pmSubsidy)}`],
        ...(cmSubsidy > 0 ? [['State Government Additional Subsidy', `- ${formatCurrency(cmSubsidy)}`]] : []),
        ['Net Effective Consumer Investment', formatCurrency(netPayable)],
        ['Estimated Annual Electricity Bill Savings', `${formatCurrency(capacity * 1450 * 7.5)} / Year (avg @ ₹7.5/unit)`],
        ['Estimated Payback Period', `${(netPayable / (capacity * 1450 * 7.5 || 1)).toFixed(1)} Years approx.`]
      ];

      financialRows.forEach(([label, val], idx) => {
        const rowBg = idx % 2 === 0 ? '#ffffff' : lightBg;
        const isHighlight = label.includes('Net Effective');
        
        doc.rect(36, y, 523, 16).fillAndStroke(isHighlight ? '#e0f2fe' : rowBg, borderColor);
        doc.fillColor(isHighlight ? primaryColor : darkText)
           .fontSize(8.5)
           .font(isHighlight ? 'Helvetica-Bold' : 'Helvetica')
           .text(label, 46, y + 4);
        doc.font(isHighlight ? 'Helvetica-Bold' : 'Helvetica')
           .text(val, 320, y + 4, { width: 230, align: 'right' });
        y += 16;
      });

      y += 14;

      // Warranties Box
      doc.rect(36, y, 523, 44).fillAndStroke('#f0fdf4', '#bbf7d0');
      doc.fillColor('#166534').fontSize(8.5).font('Helvetica-Bold')
         .text('EQUIPMENT WARRANTY & PERFORMANCE GUARANTEES', 46, y + 6);
      doc.fillColor('#15803d').fontSize(8).font('Helvetica')
         .text('• Solar PV Modules: 25 Years Linear Power Output Performance Warranty (Tier-1 DCR High-Efficiency Modules)\n• Solar Inverter: 5 / 10 Years Comprehensive Replacement Warranty\n• System Installation & Maintenance: 5 Years Comprehensive On-Site Support by Duak Energy', 46, y + 18, { lineGap: 2 });

      y += 56;

      // Signatory Box
      doc.fillColor(darkText).fontSize(8.5).font('Helvetica-Bold')
         .text('For DUAK ENERGY PRIVATE LIMITED', 36, y);
      doc.text('Customer Acceptance Signature', 350, y);

      y += 36;
      doc.font('Helvetica').fontSize(8).fillColor(mutedText)
         .text('Authorized Signatory & Seal', 36, y);
      doc.text('I hereby accept this proposal & specifications', 350, y);

      // ==========================================
      // PAGE 2: ANNEXURE-I TECHNICAL SPECIFICATIONS
      // ==========================================
      doc.addPage();

      // Top Header Page 2
      doc.rect(36, 36, 523, 24).fill(primaryColor);
      doc.fillColor('#ffffff').fontSize(10.5).font('Helvetica-Bold')
         .text('ANNEXURE-I: TECHNICAL SPECIFICATIONS & BILL OF MATERIALS', 48, 42, { align: 'center', width: 500 });

      y = 68;

      // Table Header
      doc.rect(36, y, 523, 20).fill('#e2e8f0');
      doc.fillColor(darkText).fontSize(8).font('Helvetica-Bold');
      doc.text('S.N.', 42, y + 6);
      doc.text('Item Component', 65, y + 6);
      doc.text('Technical Description & Standards Compliance', 170, y + 6);
      doc.text('Qty / Unit', 425, y + 6);
      doc.text('Make / Brand', 485, y + 6);

      y += 20;

      const techSpecs = [
        ['1', 'Solar Structure', 'Elevated/Flush Fixed Tilt Pre-GI Galvanized Mono-Rail, 150 km/h wind rated (IS 2062 / IS 2629)', '1 Set', 'DUAK / OEM'],
        ['2', 'Structure Hardware', 'SS304 / Aluminum Mid & End Clamps, Anchor Fasteners & EPDM Rubber Pads', '1 Set', 'Standard'],
        ['3', 'Solar PV Modules', `High-Efficiency DCR Mono PERC / Bifacial 550Wp Half-Cut Cells (IEC 61215/61730 & BIS)`, `${getSolarPvModuleQuantity(capacity)} Nos`, 'Tier-1 DCR'],
        ['4', 'Solar Inverter', `Grid-Tied Interactive Micro/String Solar Inverter ${capacity} kW (IP65/IP67, BIS certified)`, '1 Nos', 'DUAK / Reputed'],
        ['5', 'DC Solar Cable', '4.0 sq.mm XLPO UV-Resistant Multi-Strand Tinned Copper Solar Cable (IEC 62930)', '15 Mtrs', 'Polycab/Havells'],
        ['6', 'AC Power Cable', 'Flexible 2-Core / 4-Core Armoured Copper Cable for Inverter to Main Distribution', '15 Mtrs', 'Polycab/Havells'],
        ['7', 'Connectors & AJB', 'IP68 MC4 Connectors & DC/AC Array Junction Boxes with Surge Protection Devices', '1 Set', 'Standard OEM'],
        ['8', 'Lightning Protection', 'Early Streamer Emission (ESE) Lightning Arrestor 107kA with GI Down Conductor', '1 Nos', 'True Power'],
        ['9', 'Earthing System', 'Dual Maintenance-Free Chemical Gel Compound Earthing Electrodes (2.0 Mtr)', '2 Sets', 'HHAE / Reputed'],
        ['10', 'Net & Solar Meter', 'Bidirectional Multi-Function Solar Generation & Net Meter as per DISCOM Specs', '1 Nos', 'Secure / HPL']
      ];

      techSpecs.forEach(([sn, item, desc, qty, make], idx) => {
        const rowBg = idx % 2 === 0 ? '#ffffff' : lightBg;
        doc.rect(36, y, 523, 22).fillAndStroke(rowBg, borderColor);
        
        doc.fillColor(darkText).fontSize(7.5).font('Helvetica-Bold').text(sn, 42, y + 6);
        doc.text(item, 65, y + 6, { width: 100, height: 18, ellipsis: true });
        doc.font('Helvetica').text(desc, 170, y + 6, { width: 245, height: 18, ellipsis: true });
        doc.text(qty, 425, y + 6);
        doc.text(make, 485, y + 6);
        
        y += 22;
      });

      y += 16;

      // Terms & Conditions Block
      doc.rect(36, y, 523, 150).fillAndStroke(lightBg, borderColor);
      doc.fillColor(primaryColor).fontSize(9).font('Helvetica-Bold')
         .text('TERMS & CONDITIONS', 46, y + 8);

      const terms = [
        '1. Validity: This quotation is valid for 30 days from the date of issuance.',
        '2. Subsidy Disbursement: Subsidy will be directly credited to the consumer bank account by the Government of India via the National Portal DBT mechanism upon commissioning.',
        '3. Scope of Work: Turnkey supply, installation, testing, DISCOM net metering coordination, and plant commissioning.',
        '4. Consumer Scope: Shadow-free rooftop space, water supply for cleaning, and grid electricity connection.',
        '5. Payment Milestones: 20% Advance with Order, 60% upon Material Delivery at Site, 20% upon Net Meter Testing & Commissioning.',
        '6. Delivery & Installation: Completed within 15-30 working days from DISCOM feasibility approval.',
        '7. Jurisdiction: All disputes subject to local territorial jurisdiction.'
      ];

      let termY = y + 24;
      doc.fillColor(darkText).fontSize(7.5).font('Helvetica');
      terms.forEach(t => {
        doc.text(t, 46, termY, { width: 503 });
        termY += 15;
      });

      // Footer
      doc.fontSize(7.5).fillColor(mutedText).font('Helvetica')
         .text('Duak Energy Private Limited — Empowering India with Clean, Sustainable Rooftop Solar Energy', 36, 770, { align: 'center', width: 523 });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function generateStandardPdf(title, subtitle, fields = [], summary = '') {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 36, bottom: 36, left: 36, right: 36 },
        bufferPages: true,
        autoFirstPage: true
      });

      const buffers = [];
      doc.on('data', buffers.push.bind(buffers));
      doc.on('end', () => resolve(Buffer.concat(buffers)));

      const primaryColor = '#0f3a78';
      const secondaryColor = '#2563eb';
      const darkText = '#1e293b';
      const mutedText = '#64748b';
      const lightBg = '#f8fafc';
      const borderColor = '#cbd5e1';

      // Header Bar
      doc.rect(36, 36, 523, 62).fillAndStroke(lightBg, borderColor);
      doc.fillColor(primaryColor).fontSize(16).font('Helvetica-Bold')
         .text('DUAK ENERGY PRIVATE LIMITED', 48, 48);
      doc.fillColor(mutedText).fontSize(8.5).font('Helvetica')
         .text('CIN: U40108CH2023PTC045012 | Solar Rooftop Channel Partner', 48, 68);
      doc.fillColor(secondaryColor).fontSize(8.5).font('Helvetica-Bold')
         .text('Web: www.duakenergy.com | Email: info@duakenergy.com', 48, 80);

      let y = 110;

      // Title
      doc.rect(36, y, 523, 24).fill(primaryColor);
      doc.fillColor('#ffffff').fontSize(11).font('Helvetica-Bold')
         .text(String(title).toUpperCase(), 48, y + 6, { align: 'center', width: 500 });

      y += 34;

      if (subtitle) {
        doc.fillColor(mutedText).fontSize(9).font('Helvetica-Bold')
           .text(subtitle, 36, y);
        y += 16;
      }

      // Fields Table
      if (fields.length > 0) {
        fields.forEach(([label, value], idx) => {
          const rowBg = idx % 2 === 0 ? '#ffffff' : lightBg;
          doc.rect(36, y, 523, 18).fillAndStroke(rowBg, borderColor);
          doc.fillColor(darkText).fontSize(8.5).font('Helvetica-Bold')
             .text(label, 46, y + 5);
          doc.font('Helvetica')
             .text(String(value || '—'), 220, y + 5, { width: 330 });
          y += 18;
        });
      }

      y += 16;

      if (summary) {
        doc.rect(36, y, 523, 80).fillAndStroke(lightBg, borderColor);
        doc.fillColor(primaryColor).fontSize(9).font('Helvetica-Bold')
           .text('OFFICIAL DECLARATION & NOTES', 46, y + 8);
        doc.fillColor(darkText).fontSize(8.5).font('Helvetica')
           .text(summary, 46, y + 24, { width: 503, lineGap: 3 });
        y += 94;
      }

      // Signatory
      y = Math.max(y, 650);
      doc.fillColor(darkText).fontSize(8.5).font('Helvetica-Bold')
         .text('For DUAK ENERGY PRIVATE LIMITED', 36, y);
      doc.text('Authorized Representative Signature', 350, y);

      y += 36;
      doc.font('Helvetica').fontSize(8).fillColor(mutedText)
         .text('Authorized Signatory & Seal', 36, y);
      doc.text('Verified & Approved', 350, y);

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function sanitize(str) {
  if (!str) return '';
  return String(str)
    .replace(/[\u03A9\u2126]/g, 'Ohms')
    .replace(/[\u00B7\u2022]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^\x00-\x7F]/g, '');
}

function humanize(val) {
  if (!val) return '—';
  const str = String(val).trim();
  const map = {
    'rcc_flat': 'RCC Flat Roof',
    'tin_shed': 'Metal / Tin Shed',
    'asbestos': 'Asbestos Cement Sheet',
    'clay_tile': 'Slanted Clay Tile',
    'gazebo_elevated': 'Elevated Gazebo / Pergola',
    'ground': 'Ground Mounted Array',
    'good': 'Good / Sound Condition',
    'minor_cracks': 'Minor Cracks Observed',
    'needs_waterproofing': 'Needs Waterproofing',
    'weak_structure': 'Weak / Risky Structure',
    'true_south': 'True South (180 deg)',
    'south_east': 'South-East Orientation',
    'south_west': 'South-West Orientation',
    'east_west': 'East-West Dual Tilt',
    'optimal': 'Optimal (Shortest Run, Zero Shadow)',
    'sub_optimal': 'Sub-Optimal Placement',
    'poor_excess_wiring': 'Poor (Excess Wiring Wasted)',
    'hdg_galvanized': 'Hot Dip Galvanized (HDG 80u)',
    'pre_galvanized': 'Pre-Galvanized (GP)',
    'anodized_aluminum': 'Anodized Aluminum',
    'mild_steel': 'Painted Mild Steel (MS)',
    'ss_304': 'Stainless Steel (SS 304)',
    'galvanized': 'Galvanized High-Tensile (8.8)',
    'mild_steel_iron': 'Iron / MS (Rust Risk)',
    'all_tight_torqued': 'All Tight & Torqued with Washers',
    'some_loose_bolts': 'Some Loose Fasteners Found',
    'missing_washers': 'Missing Spring/Flat Washers',
    'proper_chemical_anchor': 'Proper Chemical Anchor Grouting',
    'standard_fastener': 'Mechanical Expansion Bolts',
    'weight_ballast': 'Concrete Ballast Blocks',
    'slab_chipping_damage': 'Slab Chipped / Waterproof Damaged',
    'adequate_bracing': 'Adequate Cross-Bracing',
    'moderate_shake': 'Moderate Sway under Pressure',
    'no_bracing': 'No Diagonal Bracing Installed',
    'proper_epdm_clamps': 'Proper Clamps with EPDM Rubber',
    'over_tightened_bending': 'Over-tightened (Frame Bent)',
    'under_tightened': 'Under-tightened / Loose Clamp',
    'zinc_spray_applied': 'Zinc Cold-Galv Spray Applied',
    'raw_unprotected_rusting': 'Raw Cut Edges Unprotected',
    'mono_perc': 'Mono PERC DCR',
    'bifacial': 'Bifacial DCR',
    'topcon': 'TOPCon High Efficiency',
    'polycrystalline': 'Polycrystalline',
    'ip68_crimped_properly': 'IP68 Crimped & Sealed',
    'loose_unsealed': 'Loose / Unsealed Terminations',
    'taped': 'Taped Terminations (Safety Hazard)',
    '4sqmm_solar_uv': '4.0 sq.mm XLPO UV Solar Cable',
    '6sqmm_solar_uv': '6.0 sq.mm XLPO UV Solar Cable',
    'standard_wire': 'Standard PVC Wire (Non-UV)',
    'uv_pvc_pipe': 'Rigid UV PVC Conduit Pipe',
    'gi_conduit': 'GI Heavy Duty Metal Conduit',
    'flexible_pipe': 'Flexible PVC Pipe',
    'exposed_bare': 'Exposed Bare Cable (UV Hazard)',
    'shortest_safe_path': 'Shortest Safe Path (Optimal)',
    'excessive_coiled_wiring': 'Excessive Coiled Wiring',
    'messy_zigzag': 'Messy Zig-Zag Route',
    'uv_nylon_or_ss': 'UV Nylon / SS 304 Cable Ties',
    'hanging_unclipped': 'Hanging / Unclipped Loops',
    'no_ties': 'No Cable Ties Used',
    'shaded_ventilated_wall': 'Shaded & Ventilated Wall',
    'indoor_room': 'Dedicated Utility Room',
    'direct_sun_rain': 'Exposed to Direct Sun & Rain',
    'poor_ventilation': 'Congested / Poor Ventilation',
    'eye_level': 'Eye-Level (1.2m - 1.5m)',
    'too_high': 'Too High (Ladder Required)',
    'too_low_ground': 'Too Low (Water Splash Risk)',
    'adequate_clearance': 'Adequate (20cm+ Clearance)',
    'congested_blocked': 'Congested / Blocked Heatsink',
    'normal_generation': 'Normal Generation (Green LED)',
    'grid_fault': 'Grid Fault / Waiting Voltage',
    'error_code_active': 'Error Code Active on Display',
    '3_separate_pits': '3 Dedicated Earth Pits (Inv, DC, LA)',
    '2_pits_combined': '2 Earth Pits (Combined Inverter/DC)',
    '1_shared': '1 Shared Earth Pit (High Risk)',
    'no_dedicated_pit': 'No Dedicated Pit (House Ground)',
    'copper_bonded_rod': 'Copper Bonded Steel Electrode',
    'gi_pipe_electrode': 'Hot Dip GI Pipe Electrode',
    'pure_copper_rod': 'Pure Solid Copper Rod',
    'gi_flat_strip': '25x3 mm GI Flat Strip',
    'copper_flat_strip': '25x3 mm Copper Flat Strip',
    'insulated_copper_wire': '10/16 sq.mm Green Copper Wire',
    'passed': 'APPROVED / PASSED',
    'conditional_pass': 'CONDITIONAL PASS',
    'failed_rectification_needed': 'RECTIFICATION REQUIRED',
  };
  return map[str] || str.replace(/_/g, ' ');
}

function generateSurveyPdf({ lead, survey, photos, supervisor }) {
  const { resolveUploadPath } = require('./storage');
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 26, bottom: 26, left: 36, right: 36 },
        bufferPages: true,
        autoFirstPage: true
      });

      const buffers = [];
      doc.on('data', buffers.push.bind(buffers));
      doc.on('end', () => resolve(Buffer.concat(buffers)));

      const primaryColor = '#0f3a78';
      const secondaryColor = '#0284c7';
      const greenColor = '#16a34a';
      const amberColor = '#d97706';
      const redColor = '#dc2626';
      const darkText = '#1e293b';
      const mutedText = '#64748b';
      const lightBg = '#f8fafc';
      const borderColor = '#cbd5e1';

      // Parse survey data
      let data = {};
      if (survey && survey.data) {
        data = typeof survey.data === 'string' ? JSON.parse(survey.data) : survey.data;
      }
      const photoList = Array.isArray(photos) && photos.length > 0 ? photos : (survey && survey.photos ? (typeof survey.photos === 'string' ? JSON.parse(survey.photos) : survey.photos) : []);

      // Calculate score
      let score = 100;
      if (data.positioningChoice === 'sub_optimal') score -= 5;
      if (data.positioningChoice === 'poor_excess_wiring') score -= 10;
      if (data.roofCondition === 'minor_cracks') score -= 3;
      if (data.roofCondition === 'needs_waterproofing') score -= 8;
      if (data.roofCondition === 'weak_structure') score -= 15;
      if (data.fastenersMaterial === 'mild_steel_iron') score -= 10;
      if (data.fastenersTightness === 'some_loose_bolts') score -= 8;
      if (data.fastenersTightness === 'missing_washers') score -= 6;
      if (data.groutingAnchoringQuality === 'slab_chipping_damage') score -= 10;
      if (data.windLoadBracing === 'no_bracing') score -= 8;
      if (data.windLoadBracing === 'moderate_shake') score -= 4;
      if (data.noBrokenGlass === false) score -= 20;
      if (data.noMicroCracks === false) score -= 12;
      if (data.cableProtectionConduit === 'exposed_bare') score -= 10;
      if (data.cableRouteEfficiency === 'excessive_coiled_wiring') score -= 6;
      if (data.cableRouteEfficiency === 'messy_zigzag') score -= 8;
      if (data.inverterLocation === 'direct_sun_rain') score -= 8;
      if (data.dedicatedEarthPitsCount === '1_shared') score -= 8;
      if (data.dedicatedEarthPitsCount === 'no_dedicated_pit') score -= 15;
      const mistakes = Array.isArray(data.commonInstallerMistakes) ? data.commonInstallerMistakes : [];
      score -= (mistakes.length * 4);
      score = Math.max(0, Math.min(100, Math.round(score)));

      let grade = 'A+';
      let gradeLabel = 'EXCELLENT QA COMPLIANCE';
      let gradeColor = greenColor;
      if (score >= 90) { grade = 'A+'; gradeLabel = 'EXCELLENT QA COMPLIANCE'; gradeColor = greenColor; }
      else if (score >= 80) { grade = 'A'; gradeLabel = 'GOOD QUALITY STANDARDS'; gradeColor = greenColor; }
      else if (score >= 70) { grade = 'B'; gradeLabel = 'SATISFACTORY COMPLIANCE'; gradeColor = amberColor; }
      else if (score >= 55) { grade = 'C'; gradeLabel = 'RECTIFICATION NEEDED'; gradeColor = amberColor; }
      else { grade = 'D'; gradeLabel = 'CRITICAL DEFECTS FOUND'; gradeColor = redColor; }

      const surveyDate = data.surveyDate || (survey && survey.survey_date ? String(survey.survey_date).slice(0, 10) : new Date().toISOString().slice(0, 10));
      const refNo = `DUK-SRV-${lead.id}-${surveyDate.replace(/-/g, '')}`;

      // =========================================================================
      // PAGE 1: COMPREHENSIVE SITE INSPECTION, TECHNICAL CHECKLIST & SIGN-OFF
      // =========================================================================

      // Top Brand Box
      doc.rect(36, 26, 380, 48).fillAndStroke(lightBg, borderColor);
      doc.fillColor(primaryColor).fontSize(13).font('Helvetica-Bold')
         .text('DUAK ENERGY PVT LTD', 44, 33);
      doc.fillColor(secondaryColor).fontSize(7.5).font('Helvetica-Bold')
         .text('Rooftop Solar EPC Quality Assurance & Technical Inspection Division', 44, 48);
      doc.fillColor(mutedText).fontSize(7).font('Helvetica')
         .text('Standard: IEC 62446 / MNRE Guidelines / PM-Surya Ghar QA Benchmark', 44, 59);

      // Scorecard Box on Right
      doc.rect(424, 26, 135, 48).fillAndStroke('#ffffff', gradeColor);
      doc.rect(424, 26, 135, 48).lineWidth(1.5).stroke(gradeColor);
      doc.fillColor(gradeColor).fontSize(16).font('Helvetica-Bold')
         .text(grade, 424, 31, { width: 135, align: 'center' });
      doc.fillColor(darkText).fontSize(8).font('Helvetica-Bold')
         .text(`${score} / 100`, 424, 49, { width: 135, align: 'center' });
      doc.fillColor(mutedText).fontSize(6.5).font('Helvetica-Bold')
         .text(gradeLabel, 424, 60, { width: 135, align: 'center' });

      let y = 80;

      // Title & Ref No Strip
      doc.rect(36, y, 523, 16).fill('#0f172a');
      doc.fillColor('#ffffff').fontSize(8).font('Helvetica-Bold')
         .text('OFFICIAL SITE INSPECTION & AUDIT REPORT', 44, y + 4.5);
      doc.fillColor('#94a3b8').fontSize(7).font('Helvetica')
         .text(`Report Ref: ${refNo}`, 36, y + 4.5, { width: 513, align: 'right' });

      y += 20;

      // Customer & Site Details Table
      const rowH = 14.5;
      const custRows = [
        ['CONSUMER NAME', sanitize(String(lead.name || 'N/A').toUpperCase()), 'LEAD ID / CONSUMER NO.', `#${lead.id} / ${lead.consumer_no || 'N/A'}`],
        ['SITE ADDRESS', sanitize([lead.address, lead.sub_district, lead.city_name, lead.district_name, lead.state_name].filter(Boolean).join(', ') || 'N/A'), 'CONTACT PHONE', String(lead.phone || 'N/A')],
        ['SYSTEM CAPACITY', `${lead.applied_capacity || lead.approved_capacity || data.inverterCapacityKw || 3} kWp`, 'DISCOM NAME', sanitize(String(lead.discom_name || 'N/A'))],
        ['INSPECTION DATE', surveyDate, 'GPS COORDINATES', (data.latitude && data.longitude) ? `${data.latitude} N, ${data.longitude} E` : 'Not Recorded'],
        ['SUPERVISOR / INSPECTOR', sanitize(`${data.inspectorName || supervisor?.name || 'Supervisor'} (${data.inspectorPhone || supervisor?.phone || '—'})`), 'ASSIGNED INSTALLER', sanitize(`${data.installerName || lead.installer_name || 'Assigned EPC'} (${data.installerPhone || lead.installer_phone || '—'})`)],
      ];

      custRows.forEach(([lKey, lVal, rKey, rVal], idx) => {
        const rBg = idx % 2 === 0 ? '#ffffff' : lightBg;
        doc.rect(36, y, 523, rowH).fillAndStroke(rBg, borderColor);

        doc.fillColor(mutedText).fontSize(6.5).font('Helvetica-Bold').text(lKey, 42, y + 4, { width: 95 });
        doc.fillColor(darkText).fontSize(7).font('Helvetica-Bold').text(lVal, 138, y + 4, { width: 148, height: 11, ellipsis: true });

        doc.fillColor(mutedText).fontSize(6.5).font('Helvetica-Bold').text(rKey, 292, y + 4, { width: 100 });
        doc.fillColor(darkText).fontSize(7).font('Helvetica-Bold').text(rVal, 395, y + 4, { width: 158, height: 11, ellipsis: true });

        y += rowH;
      });

      y += 8;

      // Section A: Technical Quality Checklist Table
      doc.fillColor(primaryColor).fontSize(8).font('Helvetica-Bold')
         .text('A. TECHNICAL QUALITY & INSTALLATION CHECKLIST', 36, y);
      y += 10;

      // Table Header
      doc.rect(36, y, 523, 14).fill('#f1f5f9');
      doc.fillColor(mutedText).fontSize(6.5).font('Helvetica-Bold');
      doc.text('INSPECTION PARAMETER', 42, y + 4);
      doc.text('STANDARD / SPECIFICATION', 160, y + 4);
      doc.text('OBSERVED SITE STATUS', 325, y + 4);
      doc.text('RESULT', 495, y + 4, { width: 55, align: 'center' });

      y += 14;

      const techChecklist = [
        ['Roof Civil & Orientation', 'True South (180 deg Azimuth) / Sound RCC or Tin Shed', `${humanize(data.roofType || 'rcc_flat')} - ${humanize(data.arrayOrientation || 'true_south')} (${data.tiltAngleDeg || '20'} deg Tilt)`, (data.roofCondition === 'good' && data.arrayOrientation === 'true_south') ? 'PASS' : 'WARN'],
        ['Array Placement & Routing', 'Optimized distance to inverter; minimal DC cable run', data.positioningChoice === 'optimal' ? 'Optimal Placement (Minimal Loss)' : data.positioningChoice === 'poor_excess_wiring' ? 'Poor (Excess Wiring Wasted)' : 'Sub-Optimal Placement', data.positioningChoice === 'optimal' ? 'PASS' : data.positioningChoice === 'poor_excess_wiring' ? 'FAIL' : 'WARN'],
        ['Mounting Structure (MMS)', 'Hot Dip Galvanized (HDG 80u) / Anodized Aluminum', `${humanize(data.structureMaterial || 'hdg_galvanized')} - ${humanize(data.windLoadBracing || 'adequate_bracing')}`, (data.structureMaterial === 'mild_steel' || data.windLoadBracing === 'no_bracing') ? 'WARN' : 'PASS'],
        ['Fasteners & Nut-Bolts', 'SS 304 Stainless Steel Grade with Spring Washers', `${humanize(data.fastenersMaterial || 'ss_304')} - ${humanize(data.fastenersTightness || 'all_tight_torqued')}`, (data.fastenersMaterial === 'mild_steel_iron' || data.fastenersTightness === 'some_loose_bolts') ? 'FAIL' : 'PASS'],
        ['Grouting & Waterproofing', 'Chemical Anchor / Non-Shrink Grouting (No Chipping)', `${humanize(data.groutingAnchoringQuality || 'proper_chemical_anchor')}`, data.groutingAnchoringQuality === 'slab_chipping_damage' ? 'FAIL' : 'PASS'],
        ['PV Modules Physical Check', 'Tier-1 Mono PERC/Bifacial; Zero glass cracks/hotspots', `${data.totalModulesCount || '—'} Modules - ${data.moduleWattageWp ? data.moduleWattageWp + 'Wp' : '540Wp+'} (${data.noBrokenGlass !== false ? 'Zero Glass Cracks' : 'Broken Glass Detected'})`, (data.noBrokenGlass === false || data.noMicroCracks === false) ? 'FAIL' : 'PASS'],
        ['DC & AC Cable Routing', '4/6 sq.mm XLPO UV Solar Cable in Rigid Conduits', `${humanize(data.dcCableSpec || '4sqmm_solar_uv')} in ${humanize(data.cableProtectionConduit || 'uv_pvc_pipe')} (Drip loops: ${data.dripLoopProvided !== false ? 'Yes' : 'No'})`, (data.cableProtectionConduit === 'exposed_bare' || data.cableRouteEfficiency === 'excessive_coiled_wiring') ? 'WARN' : 'PASS'],
        ['Inverter & Distribution Box', 'Eye-level shaded wall with IP65 SPD Protection', `${data.inverterMake || 'Solar Inverter'} (${data.inverterCapacityKw || '—'} kW) - ${humanize(data.inverterLocation || 'shaded_ventilated_wall')}`, data.inverterLocation === 'direct_sun_rain' ? 'WARN' : 'PASS'],
        ['Dedicated Earth Pits', '3 Separate Earth Pits (Inverter, DC & LA) < 5 Ohms', `${humanize(data.dedicatedEarthPitsCount || '3_separate_pits')} (${data.earthPitValueOhms ? data.earthPitValueOhms + ' Ohms' : '< 5 Ohms'} - Chemical Compound)`, data.dedicatedEarthPitsCount === 'no_dedicated_pit' ? 'FAIL' : data.dedicatedEarthPitsCount === '1_shared' ? 'WARN' : 'PASS'],
        ['Lightning Protection (LA)', 'LA 1m+ above array; Dedicated 25x3 GI Down Strip', `LA Installed: ${data.lightningArresterInstalled !== false ? 'Yes' : 'No'} (${data.laHeightAboveArrayMetres || '1.5'}m elevation - Dedicated Pit: ${data.laDedicatedEarthPit !== false ? 'Yes' : 'No'})`, data.lightningArresterInstalled === false ? 'FAIL' : 'PASS'],
      ];

      const itemRowH = 14.5;
      techChecklist.forEach(([param, spec, obs, res], idx) => {
        const rBg = idx % 2 === 0 ? '#ffffff' : lightBg;
        doc.rect(36, y, 523, itemRowH).fillAndStroke(rBg, borderColor);

        doc.fillColor(darkText).fontSize(6.5).font('Helvetica-Bold').text(sanitize(param), 42, y + 4, { width: 115, height: 11, ellipsis: true });
        doc.fillColor(mutedText).fontSize(6.5).font('Helvetica').text(sanitize(spec), 160, y + 4, { width: 160, height: 11, ellipsis: true });
        doc.fillColor(darkText).fontSize(6.5).font('Helvetica').text(sanitize(obs), 325, y + 4, { width: 165, height: 11, ellipsis: true });

        const resColor = res === 'PASS' ? greenColor : res === 'WARN' ? amberColor : redColor;
        const resBg = res === 'PASS' ? '#dcfce7' : res === 'WARN' ? '#fef3c7' : '#fee2e2';
        doc.rect(498, y + 2, 48, 10.5).fill(resBg);
        doc.fillColor(resColor).fontSize(6).font('Helvetica-Bold').text(res, 498, y + 3.5, { width: 48, align: 'center' });

        y += itemRowH;
      });

      y += 8;

      // Section B: Installer Defects Audit Box
      doc.fillColor(primaryColor).fontSize(8).font('Helvetica-Bold')
         .text('B. INSTALLER DEFECTS AUDIT & WORKMANSHIP EVALUATION', 36, y);
      y += 10;

      const mistakeMap = {
        excess_dc_cable_wasted: 'Excess DC cable coiled loosely instead of direct shortest route',
        loose_nut_bolts: 'Loose mounting nuts, missing spring washers or untightened mid-clamps',
        no_cable_conduit: 'Exposed bare solar wires without UV conduits or cable protection trays',
        unsealed_roof_holes: 'Civil anchor drill holes left unsealed with silicone/waterproofing',
        hanging_messy_wiring: 'Messy hanging wire loops under modules prone to water dripping',
        inverter_direct_sunlight: 'Inverter mounted directly under sunlight without protective rain canopy',
        shared_single_earth_pit: 'Single shared earth pit used instead of dedicated 3-pit design',
        no_ferrule_cable_tags: 'Missing phase identification ferrules, polarity tags & MC4 heatshrink',
        module_frame_scratched: 'Scratched module frames, bent purlins or dented panel borders',
        debris_left_on_roof: 'Construction debris, cut wire pieces, or loose screws left on customer roof'
      };

      if (mistakes.length > 0) {
        const boxH = Math.min(48, 14 + (mistakes.length * 11));
        doc.rect(36, y, 523, boxH).fillAndStroke('#fef2f2', '#fecaca');
        doc.fillColor(redColor).fontSize(7).font('Helvetica-Bold')
           .text(`[!] ${mistakes.length} WORKMANSHIP DEFECT(S) IDENTIFIED BY SUPERVISOR:`, 44, y + 4);
        let mY = y + 14;
        mistakes.slice(0, 3).forEach(mKey => {
          const mText = mistakeMap[mKey] || mKey.replace(/_/g, ' ');
          doc.fillColor('#991b1b').fontSize(6.5).font('Helvetica')
             .text(`- ${mText}`, 50, mY, { width: 495, height: 10, ellipsis: true });
          mY += 10.5;
        });
        y += boxH;
      } else {
        doc.rect(36, y, 523, 20).fillAndStroke('#f0fdf4', '#bbf7d0');
        doc.fillColor(greenColor).fontSize(7.5).font('Helvetica-Bold')
           .text('ZERO INSTALLER DEFECTS IDENTIFIED', 44, y + 5);
        doc.fillColor('#15803d').fontSize(6.5).font('Helvetica')
           .text('All mechanical mounting, wiring conduiting, inverter protection, and earthing meet Duak Energy QA standards.', 220, y + 5, { width: 330 });
        y += 20;
      }

      y += 6;

      // Section C: Rectification Punch List
      doc.fillColor(primaryColor).fontSize(8).font('Helvetica-Bold')
         .text('C. RECTIFICATION ACTION PUNCH LIST (FOR INSTALLER)', 36, y);
      y += 10;

      doc.rect(36, y, 523, 30).fillAndStroke(lightBg, borderColor);
      doc.fillColor(darkText).fontSize(6.5).font('Helvetica')
         .text(sanitize(data.punchListForInstaller || 'No immediate rectification action items. Site is cleared for final commissioning and DISCOM net-meter inspection.'), 44, y + 5, { width: 505, height: 22, ellipsis: true, lineGap: 1.5 });

      y += 36;

      // Section D: Supervisor Summary & Remarks
      doc.fillColor(primaryColor).fontSize(8).font('Helvetica-Bold')
         .text('D. SUPERVISOR SUMMARY & TECHNICAL REMARKS', 36, y);
      y += 10;

      doc.rect(36, y, 523, 28).fillAndStroke(lightBg, borderColor);
      doc.fillColor(darkText).fontSize(6.5).font('Helvetica')
         .text(sanitize(data.supervisorSummaryNotes || data.positioningNotes || data.wiringMistakesNotes || 'Comprehensive site inspection completed. The solar PV rooftop installation complies with MNRE safety guidelines and Duak Energy quality benchmarks.'), 44, y + 5, { width: 505, height: 20, ellipsis: true, lineGap: 1.5 });

      y += 34;

      // Section E: Final Verdict & Quality Sign-Off Box
      doc.fillColor(primaryColor).fontSize(8).font('Helvetica-Bold')
         .text('E. FINAL AUDIT VERDICT & QUALITY SIGN-OFF', 36, y);
      y += 10;

      const verdictBg = data.auditDecision === 'passed' ? '#dcfce7' : data.auditDecision === 'conditional_pass' ? '#fef3c7' : '#fee2e2';
      const verdictColor = data.auditDecision === 'passed' ? greenColor : data.auditDecision === 'conditional_pass' ? amberColor : redColor;
      const verdictText = data.auditDecision === 'passed'
        ? 'APPROVED / PASSED (Meets Duak Energy Rooftop Standards)'
        : data.auditDecision === 'conditional_pass'
        ? 'CONDITIONAL PASS (Minor Rectification Required - Low Safety Risk)'
        : 'RECTIFICATION REQUIRED (Critical Faults - Do Not Commission)';

      doc.rect(36, y, 523, 76).fillAndStroke(lightBg, borderColor);

      // Verdict strip
      doc.rect(44, y + 5, 507, 16).fill(verdictBg);
      doc.fillColor(verdictColor).fontSize(7.5).font('Helvetica-Bold')
         .text(`AUDIT VERDICT: ${verdictText}`, 50, y + 9);

      // Star rating
      doc.fillColor(darkText).fontSize(7).font('Helvetica-Bold')
         .text(`Overall Rating: ${'★'.repeat(Number(data.overallRating || 5))}${'☆'.repeat(5 - Number(data.overallRating || 5))} (${data.overallRating || 5}/5 Stars)`, 44, y + 26);

      // Signatures
      let sigY = y + 36;
      doc.lineWidth(0.5).strokeColor('#94a3b8');

      // Supervisor Signature Line
      doc.moveTo(44, sigY + 18).lineTo(230, sigY + 18).stroke();
      doc.fillColor(darkText).fontSize(7).font('Helvetica-Bold')
         .text(sanitize(data.supervisorSignatureText || data.inspectorName || supervisor?.name || 'Authorized Supervisor'), 44, sigY + 21);
      doc.fillColor(mutedText).fontSize(6).font('Helvetica')
         .text('Supervisor Digital Signature & Approval Date', 44, sigY + 29);

      // Installer Signature Line
      doc.moveTo(320, sigY + 18).lineTo(530, sigY + 18).stroke();
      doc.fillColor(darkText).fontSize(7).font('Helvetica-Bold')
         .text(sanitize(data.installerName || lead.installer_name || 'Assigned EPC Partner'), 320, sigY + 21);
      doc.fillColor(mutedText).fontSize(6.5).font('Helvetica')
         .text('Installer Acknowledgment & Handover', 320, sigY + 29);

      // =========================================================================
      // PAGE 2: PHOTOGRAPHIC AUDIT EVIDENCE (IF PHOTOS EXIST)
      // =========================================================================
      if (photoList.length > 0) {
        doc.addPage();
        let py = 26;

        doc.rect(36, py, 523, 16).fill('#0f172a');
        doc.fillColor('#ffffff').fontSize(8).font('Helvetica-Bold')
           .text('F. SITE PHOTOGRAPHIC AUDIT EVIDENCE GALLERY', 44, py + 4.5);
        doc.fillColor('#94a3b8').fontSize(7).font('Helvetica')
           .text(`Report Ref: ${refNo} | Total Photos: ${photoList.length}`, 36, py + 4.5, { width: 513, align: 'right' });

        py += 24;

        // Render photos in a clean 2-column grid
        const colW = 252;
        const imgH = 135;
        const boxH = 175;

        for (let i = 0; i < photoList.length; i++) {
          // Check if we need to add a new page (e.g. if we reached bottom of page 2 after 6 photos)
          if (i > 0 && i % 4 === 0 && (py + boxH > 750)) {
            doc.addPage();
            py = 26;
            doc.rect(36, py, 523, 16).fill('#0f172a');
            doc.fillColor('#ffffff').fontSize(8).font('Helvetica-Bold')
               .text('F. SITE PHOTOGRAPHIC AUDIT EVIDENCE GALLERY (CONT.)', 44, py + 4.5);
            py += 24;
          }

          const p = photoList[i];
          const col = (i % 4) % 2;
          const row = Math.floor((i % 4) / 2);
          const pX = 36 + (col * (colW + 19));
          const pY = py + (row * (boxH + 10));

          doc.rect(pX, pY, colW, boxH).fillAndStroke(lightBg, borderColor);

          // Find image file on disk
          let imagePath = null;
          const candidateRel = p.storedName || (p.filename ? `leads/${lead.id}/${p.filename}` : null);
          if (candidateRel) {
            imagePath = resolveUploadPath(candidateRel);
          }

          if (imagePath && fs.existsSync(imagePath)) {
            try {
              doc.image(imagePath, pX + 4, pY + 4, { fit: [colW - 8, imgH], align: 'center', valign: 'center' });
            } catch (imgErr) {
              doc.rect(pX + 4, pY + 4, colW - 8, imgH).fill('#e2e8f0');
              doc.fillColor(mutedText).fontSize(7).font('Helvetica')
                 .text('Photo Captured', pX + 4, pY + 55, { width: colW - 8, align: 'center' });
            }
          } else {
            doc.rect(pX + 4, pY + 4, colW - 8, imgH).fill('#e2e8f0');
            doc.fillColor(mutedText).fontSize(7).font('Helvetica')
               .text('Inspection Photo Available', pX + 4, pY + 55, { width: colW - 8, align: 'center' });
          }

          // Category Badge & Caption
          const categoryTag = (p.category || 'Site Photo').toUpperCase().replace(/_/g, ' ');
          doc.rect(pX + 6, pY + imgH - 12, colW - 12, 12).fill('rgba(15, 23, 42, 0.85)');
          doc.fillColor('#ffffff').fontSize(6.5).font('Helvetica-Bold')
             .text(`[${categoryTag}]`, pX + 8, pY + imgH - 9.5, { width: colW - 16 });

          const captionText = sanitize(p.caption || p.originalName || categoryTag);
          doc.fillColor(darkText).fontSize(7).font('Helvetica-Bold')
             .text(captionText, pX + 6, pY + imgH + 6, { width: colW - 12, height: 11, ellipsis: true });
          doc.fillColor(mutedText).fontSize(6.5).font('Helvetica')
             .text(p.uploadedAt ? `Uploaded: ${new Date(p.uploadedAt).toLocaleDateString('en-GB')}` : 'Site Inspection Photo', pX + 6, pY + imgH + 18);
        }
      }

      // Add page numbering across all pages at the true bottom margin
      const pages = doc.bufferedPageRange();
      for (let i = 0; i < pages.count; i++) {
        doc.switchToPage(i);
        const oldBottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        const footerY = doc.page.height - 24;
        doc.lineWidth(0.5).strokeColor('#e2e8f0');
        doc.moveTo(36, footerY - 5).lineTo(559, footerY - 5).stroke();
        doc.fontSize(6.5).fillColor('#64748b').font('Helvetica')
           .text(`Duak Energy Private Limited - Confidential Rooftop Solar Technical Audit Report | Page ${i + 1} of ${pages.count}`, 36, footerY, { align: 'center', width: 523, lineBreak: false });
        doc.page.margins.bottom = oldBottom;
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function generateInvoicePdf({ invoice, items = [], companyProfile = {} }) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 30, bottom: 30, left: 30, right: 30 },
        bufferPages: true,
        autoFirstPage: true
      });

      const buffers = [];
      doc.on('data', buffers.push.bind(buffers));
      doc.on('end', () => resolve(Buffer.concat(buffers)));

      const primaryColor = '#0e62ab';
      const darkText = '#0f172a';
      const mutedText = '#64748b';
      const borderColor = '#0e62ab';
      const lightBorder = '#0e62ab';
      const lightBg = '#f0f7fc';

      const left = 30;
      const top = 30;
      const width = 535;
      const height = 780;

      // Outer page border removed per user requirement

      let y = top + 16;
      const padX = left + 16;
      const innerW = width - 32;

      // Header Left: Company Info
      const compName = companyProfile.company_name || 'DUAK ENERGY PRIVATE LIMITED';
      const compAddress = companyProfile.company_address || 'A-5 Udyog Vihar, Road No 17, VKI Area , Sikar Road, Jaipur-302013';
      const compGstin = companyProfile.company_gstin || '08AAJCD3535F1ZQ';
      const compStateCode = companyProfile.state_code || companyProfile.stateCode || '08';
      const compUdyam = companyProfile.udyam || companyProfile.company_udyam || '';
      const compEmail = companyProfile.company_email || 'billing@duakenergy.com';
      const compPhone = companyProfile.company_phone || '+91 9314451122';

      doc.fillColor(primaryColor).fontSize(13).font('Helvetica-Bold')
         .text(compName, padX, y);
      doc.fillColor('#334155').fontSize(8).font('Helvetica')
         .text(compAddress, padX, y + 16, { width: innerW - 200 });
      const taxLineParts = [`GSTIN: ${compGstin}`, `State Code: ${compStateCode} (Rajasthan)`];
      if (compUdyam) taxLineParts.push(`UDYAM: ${compUdyam}`);
      doc.fillColor(mutedText).fontSize(7.5)
         .text(taxLineParts.join('  |  '), padX, y + 28)
         .text(`Email: ${compEmail}  |  Tel: ${compPhone}`, padX, y + 38);

      // Header Right: Tax Invoice Info
      const rightX = padX + innerW - 190;
      doc.fillColor(darkText).fontSize(12).font('Helvetica-Bold')
         .text('TAX INVOICE', rightX, y, { align: 'right', width: 190 });
      doc.fontSize(8.5).font('Helvetica')
         .text('Invoice No: ', rightX, y + 17, { align: 'right', width: 190, continued: true })
         .font('Helvetica-Bold').text(String(invoice.invoice_no || ''));

      const invDate = invoice.invoice_date ? new Date(invoice.invoice_date).toLocaleDateString('en-IN') : new Date().toLocaleDateString('en-IN');
      doc.font('Helvetica')
         .text('Date: ', rightX, y + 29, { align: 'right', width: 190, continued: true })
         .font('Helvetica-Bold').text(invDate);

      const status = String(invoice.payment_status || 'UNPAID').toUpperCase();
      const statusBg = status === 'PAID' ? '#dcfce7' : status === 'PARTIALLY_PAID' ? '#fef9c3' : '#fee2e2';
      const statusColor = status === 'PAID' ? '#15803d' : status === 'PARTIALLY_PAID' ? '#a16207' : '#b91c1c';
      doc.roundedRect(padX + innerW - 90, y + 43, 90, 15, 3).fill(statusBg);
      doc.fillColor(statusColor).fontSize(7.5).font('Helvetica-Bold')
         .text(status, padX + innerW - 90, y + 47, { align: 'center', width: 90 });

      y += 62;
      doc.lineWidth(1).strokeColor(borderColor).moveTo(padX, y).lineTo(padX + innerW, y).stroke();
      y += 8;

      // 2-Column: Billed To / Sold & Dispatched By
      const colW = (innerW - 16) / 2;
      const col1X = padX;
      const col2X = padX + colW + 16;
      const startY = y;

      // Left Column: BILLED TO
      let leftY = startY;
      doc.fillColor(mutedText).fontSize(7.5).font('Helvetica-Bold')
         .text('BILLED TO:', col1X, leftY);
      leftY += 11;

      doc.fillColor(darkText).fontSize(9.5).font('Helvetica-Bold')
         .text(invoice.buyerDisplayName || invoice.client_name || invoice.buyer_user_name || 'Customer', col1X, leftY, { width: colW - 10 });
      leftY += 12;

      if (invoice.buyerFirmName) {
        doc.fillColor('#0e62ab').fontSize(8).font('Helvetica-Bold')
           .text(`Firm: ${invoice.buyerFirmName}`, col1X, leftY, { width: colW - 10 });
        leftY += 11;
      }

      const buyerAddress = invoice.buyerDisplayAddress || [invoice.client_address, invoice.client_city, invoice.client_pincode].filter(Boolean).join(', ') || 'N/A';
      doc.fillColor(mutedText).fontSize(8).font('Helvetica')
         .text(`Address: ${buyerAddress}`, col1X, leftY, { width: colW - 10 });
      leftY += Math.max(12, doc.heightOfString(`Address: ${buyerAddress}`, { width: colW - 10, fontSize: 8 }) + 2);

      if (invoice.buyerDisplayGstin) {
        doc.fillColor(mutedText).fontSize(8).font('Helvetica')
           .text('GSTIN: ', col1X, leftY, { continued: true })
           .font('Helvetica-Bold').fillColor(darkText).text(invoice.buyerDisplayGstin);
        leftY += 11;
      }

      const buyerPhone = invoice.buyerDisplayPhone || invoice.client_phone || invoice.buyer_user_phone || 'N/A';
      doc.fillColor(mutedText).fontSize(8).font('Helvetica')
         .text(`Contact: ${buyerPhone}`, col1X, leftY);
      leftY += 11;

      const buyerType = invoice.buyerDisplayType || (invoice.buyer_type === 'client' ? 'End-User Client' : `Downline ${invoice.buyer_role || 'Partner'}`);
      doc.fillColor(mutedText).fontSize(8).font('Helvetica')
         .text(`Customer Type: ${buyerType}`, col1X, leftY);
      leftY += 11;

      // Right Column: SOLD & DISPATCHED BY
      let rightY = startY;
      doc.fillColor(mutedText).fontSize(7.5).font('Helvetica-Bold')
         .text('SOLD & DISPATCHED BY:', col2X, rightY);
      rightY += 11;

      doc.fillColor(darkText).fontSize(9.5).font('Helvetica-Bold')
         .text(invoice.sellerDisplayName || invoice.seller_name || 'Duak', col2X, rightY, { width: colW - 10 });
      rightY += 12;

      const sellerFirmName = invoice.sellerFirmName || companyProfile.company_name;
      if (sellerFirmName) {
        doc.fillColor('#0e62ab').fontSize(8).font('Helvetica-Bold')
           .text(`Firm: ${sellerFirmName}`, col2X, rightY, { width: colW - 10 });
        rightY += 11;
      }

      const sellerAddress = invoice.sellerDisplayAddress || companyProfile.company_address || 'A-5 Udyog Vihar, Road No 17, VKI Area , Sikar Road, Jaipur-302013';
      doc.fillColor(mutedText).fontSize(8).font('Helvetica')
         .text(`Address: ${sellerAddress}`, col2X, rightY, { width: colW - 10 });
      rightY += Math.max(12, doc.heightOfString(`Address: ${sellerAddress}`, { width: colW - 10, fontSize: 8 }) + 2);

      const sellerGstin = invoice.sellerDisplayGstin || companyProfile.company_gstin || '08AAJCD3535F1ZQ';
      if (sellerGstin) {
        doc.fillColor(mutedText).fontSize(8).font('Helvetica')
           .text('GSTIN: ', col2X, rightY, { continued: true })
           .font('Helvetica-Bold').fillColor(darkText).text(sellerGstin);
        rightY += 11;
      }

      const sellerPhone = invoice.sellerDisplayPhone || invoice.seller_phone || companyProfile.company_phone || 'N/A';
      doc.fillColor(mutedText).fontSize(8).font('Helvetica')
         .text(`Contact: ${sellerPhone}`, col2X, rightY);
      rightY += 11;

      const sellerRole = invoice.sellerDisplayRole || invoice.seller_role || 'Admin';
      doc.fillColor(mutedText).fontSize(8).font('Helvetica')
         .text(`Role: ${sellerRole}`, col2X, rightY);
      rightY += 11;

      y = Math.max(leftY, rightY) + 8;

      // Items Table Header
      const thY = y;
      doc.rect(padX, thY, innerW, 18).fill(lightBg);
      doc.fillColor(primaryColor).fontSize(7.5).font('Helvetica-Bold');
      doc.text('#', padX + 4, thY + 5, { width: 20 });
      doc.text('PRODUCT / EQUIPMENT DESCRIPTION', padX + 26, thY + 5, { width: 215 });
      doc.text('HSN', padX + 245, thY + 5, { width: 45, align: 'center' });
      doc.text('QTY', padX + 295, thY + 5, { width: 45, align: 'center' });
      doc.text('RATE (INR)', padX + 345, thY + 5, { width: 50, align: 'right' });
      doc.text('GST', padX + 400, thY + 5, { width: 35, align: 'center' });
      doc.text('AMOUNT (INR)', padX + 440, thY + 5, { width: 55, align: 'right' });
      y += 18;

      // Table Rows - Clean without horizontal dividing lines
      items.forEach((it, idx) => {
        const itemY = y;
        const rowH = (it.serials && it.serials.length > 0) ? 26 : 18;
        doc.fillColor(darkText).fontSize(8).font('Helvetica');
        doc.text(String(idx + 1), padX + 4, itemY + 4, { width: 20 });
        doc.font('Helvetica-Bold').text(it.product_name || 'Product', padX + 26, itemY + 4, { width: 215 });

        if (it.serials && it.serials.length > 0) {
          const serialsStr = it.serials.map(s => s.serial_no).slice(0, 4).join(', ');
          doc.fontSize(7).font('Helvetica').fillColor(primaryColor)
             .text(`Serials: ${serialsStr}${it.serials.length > 4 ? '...' : ''}`, padX + 26, itemY + 14, { width: 215 });
        }

        const qty = `${it.quantity || 1} ${it.unit_label || 'Nos'}`;
        const unitPrice = Number(it.unit_price || it.unitPrice || 0).toLocaleString('en-IN');
        const gstRate = `${it.gst_rate || it.gstRate || 0}%`;
        const totalAmount = Number(it.total_amount || it.totalAmount || 0).toLocaleString('en-IN');

        doc.fontSize(7.5).font('Helvetica').fillColor(darkText);
        doc.text(it.hsn_code || '8541', padX + 245, itemY + 4, { width: 45, align: 'center' });
        doc.font('Helvetica-Bold').text(qty, padX + 295, itemY + 4, { width: 45, align: 'center' });
        doc.font('Helvetica').text(unitPrice, padX + 345, itemY + 4, { width: 50, align: 'right' });
        doc.text(gstRate, padX + 400, itemY + 4, { width: 35, align: 'center' });
        doc.font('Helvetica-Bold').text(totalAmount, padX + 440, itemY + 4, { width: 55, align: 'right' });

        y += rowH;
      });

      // Reserved Items Area - Expanded to utilize the page
      const itemsAreaBottom = Math.max(545, y);

      // Draw vertical column separator lines for items down to itemsAreaBottom
      const colDividers = [padX + 24, padX + 242, padX + 292, padX + 342, padX + 397, padX + 437];
      colDividers.forEach(colX => {
        doc.lineWidth(0.8).strokeColor(primaryColor).moveTo(colX, thY).lineTo(colX, itemsAreaBottom).stroke();
      });

      // Horizontal divider between items area and integrated table footer
      doc.lineWidth(1.2).strokeColor(primaryColor).moveTo(padX, itemsAreaBottom).lineTo(padX + innerW, itemsAreaBottom).stroke();

      // Integrated Table Footer: Bank Details (Left: colSpan 4) + Totals (Right: colSpan 3)
      const splitColX = padX + 342; // Exactly aligned with the line after Qty
      const footerStartY = itemsAreaBottom + 8;

      // Left Column: Bank Details & Terms
      const bankName = companyProfile.bank_name || 'HDFC Bank Ltd';
      const acNo = companyProfile.account_no || companyProfile.account_number || '50200089123849';
      const ifsc = companyProfile.ifsc_code || 'HDFC0001234';
      const branch = companyProfile.branch_name || companyProfile.branch || 'Jaipur Central';
      const upi = (companyProfile.upi_id || companyProfile.upiId || '').trim();

      doc.fillColor(primaryColor).fontSize(8).font('Helvetica-Bold')
         .text('Bank & Payment Details:', padX + 8, footerStartY);
      doc.font('Helvetica').fontSize(7.5).fillColor(darkText)
         .text(`Bank: ${bankName}  |  A/c: ${acNo}`, padX + 8, footerStartY + 12)
         .text(`IFSC: ${ifsc}  |  Branch: ${branch}`, padX + 8, footerStartY + 22);

      let currentLeftY = footerStartY + 22;
      if (upi) {
        currentLeftY += 10;
        doc.text(`UPI ID: ${upi}`, padX + 8, currentLeftY);
      }

      const terms = invoice.terms_and_conditions || companyProfile.terms_and_conditions || '1. Goods once sold will be serviced under standard manufacturer warranty. 2. Payment due on receipt.';
      if (terms) {
        doc.font('Helvetica-Oblique').fontSize(7).fillColor(mutedText)
           .text(terms, padX + 8, currentLeftY + 12, { width: 342 - 20 });
      }

      // Right Column: Totals Breakdown
      const taxable = Number(invoice.taxable_amount || invoice.taxableAmount || 0).toLocaleString('en-IN');
      const cgst = Number(invoice.cgst_amount || invoice.cgstAmount || 0).toLocaleString('en-IN');
      const sgst = Number(invoice.sgst_amount || invoice.sgstAmount || 0).toLocaleString('en-IN');
      const grandTotal = Number(invoice.grand_total || invoice.grandTotal || 0).toLocaleString('en-IN');
      const paid = Number(invoice.paid_amount || invoice.paidAmount || 0).toLocaleString('en-IN');
      const balance = Number(invoice.balance_amount || invoice.balanceAmount || 0).toLocaleString('en-IN');

      const rWidth = innerW - 342;
      let tY = footerStartY;
      const renderTotalRow = (label, val, bold = false, color = darkText, fontSize = 8) => {
        doc.fontSize(fontSize).font(bold ? 'Helvetica-Bold' : 'Helvetica').fillColor(color);
        doc.text(label, splitColX + 8, tY, { width: 90 });
        doc.text(`INR ${val}`, splitColX + 90, tY, { width: rWidth - 98, align: 'right' });
        tY += 12;
      };

      renderTotalRow('Taxable Value:', taxable);
      renderTotalRow('CGST:', cgst);
      renderTotalRow('SGST:', sgst);

      // Line above Grand Total inside right footer section
      doc.lineWidth(1).strokeColor(primaryColor).moveTo(splitColX, tY).lineTo(padX + innerW, tY).stroke();
      tY += 3;
      renderTotalRow('Total Amount (INR):', grandTotal, true, primaryColor, 9);
      renderTotalRow('Amount Paid:', paid, false, '#15803d');
      renderTotalRow('Balance Due:', balance, true, '#dc2626');

      // Table Bottom: Integrated to enclose both Bank Details and Totals
      const tableBottom = Math.max(itemsAreaBottom + 95, tY + 4);

      // Draw outer table border
      doc.lineWidth(1.2).strokeColor(primaryColor).rect(padX, thY, innerW, tableBottom - thY).stroke();
      // Draw header bottom line
      doc.lineWidth(1).strokeColor(primaryColor).moveTo(padX, thY + 18).lineTo(padX + innerW, thY + 18).stroke();
      // Vertical divider between Bank Details and Totals inside footer
      doc.lineWidth(1).strokeColor(primaryColor).moveTo(splitColX, itemsAreaBottom).lineTo(splitColX, tableBottom).stroke();

      // Signatures with clean continuous line spacing and gap above
      const sigY = Math.max(tableBottom + 45, top + height - 60);

      doc.fontSize(8).font('Helvetica').fillColor(mutedText)
         .text('Customer Signature / Seal', padX, sigY);

      const signComp = (companyProfile.company_name || 'DUAK ENERGY PRIVATE LIMITED').toUpperCase();
      doc.fontSize(8).font('Helvetica-Bold').fillColor(darkText)
         .text(`For ${signComp}`, padX + innerW - 180, sigY, { align: 'right', width: 180 });
      doc.fontSize(7.5).font('Helvetica').fillColor(mutedText)
         .text('Authorized Signatory', padX + innerW - 180, sigY + 12, { align: 'right', width: 180 });

      // Computer-generated disclaimer at the very bottom
      const discY = top + height - 20;
      doc.fontSize(7).font('Helvetica-Oblique').fillColor('#94a3b8')
         .text('* This is a computer-generated invoice and does not require a physical signature.', padX, discY, { align: 'center', width: innerW });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = { generateQuotationPdf, generateStandardPdf, generateSurveyPdf, generateInvoicePdf };


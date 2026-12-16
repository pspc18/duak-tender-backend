const leadListIndexes = [
  ['leads','idx_leads_list','ALTER TABLE leads ADD INDEX idx_leads_list (deleted_at,id)'],
  ['leads','idx_leads_filters','ALTER TABLE leads ADD INDEX idx_leads_filters (deleted_at,approval_status,lifecycle_status,conversion_status,id)'],
  ['leads','idx_leads_geo','ALTER TABLE leads ADD INDEX idx_leads_geo (state_id,district_id,city_id)'],
  ['leads','idx_leads_application','ALTER TABLE leads ADD INDEX idx_leads_application (application_number)'],
  ['leads','idx_leads_phone','ALTER TABLE leads ADD INDEX idx_leads_phone (phone)'],
  ['leads','idx_leads_consumer_no','ALTER TABLE leads ADD INDEX idx_leads_consumer_no (consumer_no)'],
  ['users','idx_users_phone','ALTER TABLE users ADD INDEX idx_users_phone (phone)'],
  ['lead_workflow_progress','idx_workflow_filter','ALTER TABLE lead_workflow_progress ADD INDEX idx_workflow_filter (stage_key,status,lead_id)'],
];

async function ensurePerformanceIndexes(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS served_geographies (
    type ENUM('state','district') NOT NULL,source_id INT UNSIGNED NOT NULL,is_active BOOLEAN NOT NULL DEFAULT TRUE,
    updated_by BIGINT UNSIGNED NULL,updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY(type,source_id),CONSTRAINT fk_served_updated_by FOREIGN KEY(updated_by) REFERENCES users(id)
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS app_settings (
    setting_key VARCHAR(100) PRIMARY KEY,setting_value TEXT NULL,category VARCHAR(40) NOT NULL,
    updated_by BIGINT UNSIGNED NULL,updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_setting_updated_by FOREIGN KEY(updated_by) REFERENCES users(id)
  ) ENGINE=InnoDB`);

  const [[settingsCount]] = await pool.query('SELECT COUNT(*) count FROM app_settings');
  if (Number(settingsCount?.count || 0) === 0) {
    let legacy = null;
    try {
      const [[row]] = await pool.query('SELECT * FROM duak_import_20260831.settings LIMIT 1');
      legacy = row;
    } catch (_) {}
    if (!legacy) {
      try {
        const [[row]] = await pool.query('SELECT * FROM duak_restructure_2.settings LIMIT 1');
        legacy = row;
      } catch (_) {}
    }
    const defaultValues = {
      companyName: legacy?.name || 'Duak Energy Pvt Ltd',
      company_name: legacy?.name || 'Duak Energy Pvt Ltd',
      mobile: legacy?.mobile || '7611070110',
      phone: legacy?.phone_number || '9314451122',
      company_phone: legacy?.phone_number || '9314451122',
      email: legacy?.gmail || 'duakoffice@gmail.com',
      company_email: legacy?.gmail || 'duakoffice@gmail.com',
      stateId: legacy?.state_id ? String(legacy.state_id) : '29',
      cityId: legacy?.city_id ? String(legacy.city_id) : '1221',
      address: legacy?.address || 'A-5 Udhyog Vihar Road No. 17, VKI Area, Jaipur (302013)',
      company_address: legacy?.address || 'A-5 Udhyog Vihar Road No. 17, VKI Area, Jaipur (302013)',
      gstin: legacy?.gstin || '08DCOPK6935H1Z2',
      company_gstin: legacy?.gstin || '08DCOPK6935H1Z2',
      cin: legacy?.cin || 'CIN01',
      pan: legacy?.pan_number || 'DCOPK6935H',
      app_version: '1.4.0',
      force_update: 'false',
      update_title: 'App Update Available! 🚀',
      update_message: 'A new version of Duak Energy Pvt. Ltd. app is available. Please update to enjoy latest features and improvements.',
      playstore_url: 'https://play.google.com/store/apps/details?id=com.duakenergy',
      appstore_url: 'https://apps.apple.com/app/idcom.duakenergy',
      store_url: 'https://play.google.com/store/apps/details?id=com.duakenergy',
    };
    const logoFile = legacy?.left_logo || 'Setting/1760768289_fX9vDuBuLS.jpeg';
    if (logoFile) {
      defaultValues.logoUrl = logoFile;
      defaultValues.logo = logoFile;
      defaultValues.logo_url = logoFile;
      defaultValues.company_logo = logoFile;
    }
    for (const [k, v] of Object.entries(defaultValues)) {
      const cat = ['app_version', 'force_update', 'update_title', 'update_message', 'playstore_url', 'appstore_url', 'store_url'].includes(k) ? 'mobile' : 'web';
      await pool.query(
        'INSERT INTO app_settings (setting_key, setting_value, category, updated_by) VALUES (?, ?, ?, 1) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)',
        [k, v, cat]
      );
    }
  }

  await pool.query(`CREATE TABLE IF NOT EXISTS financial_counters (
    \`key\` VARCHAR(100) PRIMARY KEY,\`value\` BIGINT UNSIGNED NOT NULL DEFAULT 0,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);
  for (const [table,name,sql] of leadListIndexes) {
    const [[existing]] = await pool.query(
      'SELECT 1 found FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? LIMIT 1',
      [table,name]
    );
    if (!existing) {
      try { await pool.query(sql); } catch (e) { if (e.code !== 'ER_DUP_KEYNAME') throw e; }
    }
  }
}

module.exports = { ensurePerformanceIndexes };

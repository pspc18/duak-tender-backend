CREATE DATABASE IF NOT EXISTS duak_node CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE duak_node;

CREATE TABLE IF NOT EXISTS roles (
  id SMALLINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(40) NOT NULL UNIQUE,
  name VARCHAR(80) NOT NULL,
  `rank` TINYINT UNSIGNED NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_roles_rank (`rank`)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS permissions (
  `key` VARCHAR(100) PRIMARY KEY,
  module VARCHAR(80) NOT NULL,
  description VARCHAR(255) NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS menu_items (
  id SMALLINT UNSIGNED PRIMARY KEY,
  parent_id SMALLINT UNSIGNED NULL,
  code VARCHAR(60) NOT NULL UNIQUE,
  label VARCHAR(80) NOT NULL,
  route VARCHAR(190) NULL,
  icon VARCHAR(40) NOT NULL,
  permission_key VARCHAR(100) NULL,
  sort_order SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_menu_parent FOREIGN KEY (parent_id) REFERENCES menu_items(id),
  CONSTRAINT fk_menu_permission FOREIGN KEY (permission_key) REFERENCES permissions(`key`),
  INDEX idx_menu_parent_sort (parent_id, sort_order, is_active)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  public_id CHAR(36) NOT NULL UNIQUE,
  legacy_source_id INT UNSIGNED NULL UNIQUE,
  legacy_unique_id VARCHAR(255) NULL,
  legacy_parent_id VARCHAR(200) NULL,
  legacy_role_id INT NULL,
  legacy_emp_role_id INT NULL,
  legacy_data JSON NULL,
  parent_id BIGINT UNSIGNED NULL,
  role_id SMALLINT UNSIGNED NOT NULL,
  name VARCHAR(255) NULL,
  email VARCHAR(255) NULL,
  phone VARCHAR(100) NULL,
  password_hash VARCHAR(255) NOT NULL,
  password_show VARCHAR(255) NULL,
  status ENUM('active','inactive') NOT NULL DEFAULT 'active',
  verification_status VARCHAR(50) NOT NULL DEFAULT 'pending',
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at DATETIME NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  active_unique_phone VARCHAR(100) GENERATED ALWAYS AS (CASE WHEN deleted_at IS NULL THEN phone ELSE NULL END) STORED,
  CONSTRAINT fk_users_parent FOREIGN KEY (parent_id) REFERENCES users(id),
  CONSTRAINT fk_users_role FOREIGN KEY (role_id) REFERENCES roles(id),
  CONSTRAINT fk_users_creator FOREIGN KEY (created_by) REFERENCES users(id),
  INDEX idx_users_parent_active (parent_id, deleted_at),
  INDEX idx_users_role_status (role_id, status, deleted_at),
  INDEX idx_users_name (name),
  INDEX idx_users_email (email),
  INDEX idx_users_phone (phone),
  UNIQUE KEY uq_users_active_phone (active_unique_phone),
  INDEX idx_users_legacy_unique (legacy_unique_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id SMALLINT UNSIGNED NOT NULL,
  permission_key VARCHAR(100) NOT NULL,
  PRIMARY KEY (role_id, permission_key),
  CONSTRAINT fk_rp_role FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE,
  CONSTRAINT fk_rp_permission FOREIGN KEY (permission_key) REFERENCES permissions(`key`) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS user_permission_overrides (
  user_id BIGINT UNSIGNED NOT NULL,
  permission_key VARCHAR(100) NOT NULL,
  allowed BOOLEAN NOT NULL,
  assigned_by BIGINT UNSIGNED NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, permission_key),
  CONSTRAINT fk_up_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_up_permission FOREIGN KEY (permission_key) REFERENCES permissions(`key`) ON DELETE CASCADE,
  CONSTRAINT fk_up_assigner FOREIGN KEY (assigned_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS role_menu_permissions (
  role_id SMALLINT UNSIGNED NOT NULL,
  menu_id SMALLINT UNSIGNED NOT NULL,
  PRIMARY KEY (role_id, menu_id),
  CONSTRAINT fk_rmp_role FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE,
  CONSTRAINT fk_rmp_menu FOREIGN KEY (menu_id) REFERENCES menu_items(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS user_menu_permissions (
  user_id BIGINT UNSIGNED NOT NULL,
  menu_id SMALLINT UNSIGNED NOT NULL,
  allowed BOOLEAN NOT NULL,
  assigned_by BIGINT UNSIGNED NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, menu_id),
  CONSTRAINT fk_ump_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_ump_menu FOREIGN KEY (menu_id) REFERENCES menu_items(id) ON DELETE CASCADE,
  CONSTRAINT fk_ump_assigner FOREIGN KEY (assigned_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS discoms (
  id INT UNSIGNED NOT NULL PRIMARY KEY,
  state VARCHAR(100) NULL,
  name VARCHAR(255) NOT NULL,
  short_name VARCHAR(80) NULL,
  administrator VARCHAR(500) NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_discoms_state_active (state,is_active)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS geographic_states (
  id INT UNSIGNED PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  INDEX idx_geo_states_name (name)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS geographic_districts (
  id INT UNSIGNED PRIMARY KEY,
  state_id INT UNSIGNED NOT NULL,
  name VARCHAR(100) NOT NULL,
  CONSTRAINT fk_geo_district_state FOREIGN KEY (state_id) REFERENCES geographic_states(id),
  INDEX idx_geo_district_state_name (state_id,name)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS geographic_cities (
  id INT UNSIGNED PRIMARY KEY,
  district_id INT UNSIGNED NOT NULL,
  name VARCHAR(100) NOT NULL,
  CONSTRAINT fk_geo_city_district FOREIGN KEY (district_id) REFERENCES geographic_districts(id),
  INDEX idx_geo_city_district_name (district_id,name)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lookup_options (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  type VARCHAR(50) NOT NULL,
  source_id INT UNSIGNED NULL,
  name VARCHAR(120) NOT NULL,
  UNIQUE KEY uq_lookup_type_source (type,source_id),
  INDEX idx_lookup_type_name (type,name)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS user_profiles (
  user_id BIGINT UNSIGNED PRIMARY KEY,
  username VARCHAR(200) NOT NULL DEFAULT '',
  legacy_source_id INT UNSIGNED NULL,
  profile_photo VARCHAR(255) NULL,
  personal_details JSON NULL,
  employment_details JSON NULL,
  business_details JSON NULL,
  geography JSON NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_profile_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_profile_username (username)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS user_documents (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  category VARCHAR(100) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  stored_name VARCHAR(255) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_document_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_documents_user_category (user_id,category)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS refresh_sessions (
  id CHAR(36) PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  expires_at DATETIME NOT NULL,
  revoked_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_sessions_user_active (user_id, revoked_at, expires_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  actor_user_id BIGINT UNSIGNED NULL,
  action VARCHAR(80) NOT NULL,
  entity_type VARCHAR(60) NOT NULL,
  entity_id VARCHAR(80) NULL,
  details JSON NULL,
  ip_address VARCHAR(64) NULL,
  user_agent VARCHAR(255) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_audit_actor FOREIGN KEY (actor_user_id) REFERENCES users(id),
  INDEX idx_audit_entity (entity_type, entity_id),
  INDEX idx_audit_created (created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS leads (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  public_id CHAR(36) NOT NULL UNIQUE,
  legacy_source_id INT UNSIGNED NULL UNIQUE,
  legacy_data JSON NULL,
  name VARCHAR(255) NOT NULL,
  phone VARCHAR(10) NOT NULL,
  lead_owner_id BIGINT UNSIGNED NOT NULL,
  banker_id BIGINT UNSIGNED NULL,
  added_by BIGINT UNSIGNED NOT NULL,
  client_id BIGINT UNSIGNED NULL,
  conversion_status ENUM('lead','conversion_pending','client','reverted') NOT NULL DEFAULT 'lead',
  state_id INT UNSIGNED NULL,
  district_id INT UNSIGNED NULL,
  city_id INT UNSIGNED NULL,
  join_as VARCHAR(50) NULL,
  consumer_no VARCHAR(100) NULL,
  email VARCHAR(255) NULL,
  gender VARCHAR(20) NULL,
  father_name VARCHAR(255) NULL,
  address TEXT NULL,
  sub_district VARCHAR(255) NULL,
  zip_code VARCHAR(10) NULL,
  zone VARCHAR(100) NULL,
  circle VARCHAR(100) NULL,
  division VARCHAR(100) NULL,
  feeder_name VARCHAR(150) NULL,
  roof_area_sqft VARCHAR(100) NULL,
  roof_ownership VARCHAR(150) NULL,
  registered_under_mrc VARCHAR(20) NULL,
  support_capacity DECIMAL(10,3) NULL,
  discom_id INT NULL,
  bank_loan_required ENUM('yes','no') NULL,
  application_number VARCHAR(100) NULL,
  sanctioned_load VARCHAR(100) NULL,
  applied_capacity VARCHAR(100) NULL,
  installation_date DATE NULL,
  existing_installed_capacity DECIMAL(10,3) NULL,
  project_cost DECIMAL(15,2) NULL,
  legacy_assigned_to INT NULL,
  admin_message TEXT NULL,
  jan_samarth_id VARCHAR(150) NULL,
  jan_samarth_ifsc VARCHAR(50) NULL,
  jan_samarth_branch VARCHAR(255) NULL,
  jan_samarth_bank VARCHAR(255) NULL,
  subsidy_account_holder VARCHAR(255) NULL,
  subsidy_account_no VARCHAR(100) NULL,
  subsidy_ifsc VARCHAR(50) NULL,
  subsidy_branch VARCHAR(255) NULL,
  subsidy_bank VARCHAR(255) NULL,
  loan_account_holder VARCHAR(255) NULL,
  loan_account_no VARCHAR(100) NULL,
  loan_ifsc VARCHAR(50) NULL,
  loan_branch VARCHAR(255) NULL,
  loan_bank VARCHAR(255) NULL,
  installer_id BIGINT UNSIGNED NULL,
  net_meter_no VARCHAR(100) NULL,
  solar_meter_no VARCHAR(100) NULL,
  net_phase VARCHAR(50) NULL,
  solar_phase VARCHAR(50) NULL,
  net_make_of VARCHAR(100) NULL,
  solar_make_of VARCHAR(100) NULL,
  subsidy_approval_date DATE NULL,
  approval_status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
  lifecycle_status ENUM('open','closed') NOT NULL DEFAULT 'open',
  approval_notes VARCHAR(500) NULL,
  approved_by BIGINT UNSIGNED NULL,
  approved_at DATETIME NULL,
  closed_by BIGINT UNSIGNED NULL,
  closed_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  INDEX idx_leads_owner_status (lead_owner_id, approval_status, lifecycle_status),
  INDEX idx_leads_conversion_lifecycle (conversion_status, lifecycle_status),
  INDEX idx_leads_banker (banker_id),
  INDEX idx_leads_installer (installer_id),
  INDEX idx_leads_created (created_at),
  CONSTRAINT fk_leads_owner FOREIGN KEY (lead_owner_id) REFERENCES users(id),
  CONSTRAINT fk_leads_banker FOREIGN KEY (banker_id) REFERENCES users(id),
  CONSTRAINT fk_leads_installer FOREIGN KEY (installer_id) REFERENCES users(id),
  CONSTRAINT fk_leads_added_by FOREIGN KEY (added_by) REFERENCES users(id),
  CONSTRAINT fk_leads_client FOREIGN KEY (client_id) REFERENCES users(id),
  CONSTRAINT fk_leads_approved_by FOREIGN KEY (approved_by) REFERENCES users(id),
  CONSTRAINT fk_leads_closed_by FOREIGN KEY (closed_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lead_workflow_progress (
  lead_id BIGINT UNSIGNED NOT NULL,
  stage_key VARCHAR(50) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  note VARCHAR(1000) NULL,
  updated_by BIGINT UNSIGNED NULL,
  completed_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (lead_id, stage_key),
  INDEX idx_workflow_stage_status (stage_key, status),
  CONSTRAINT fk_workflow_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
  CONSTRAINT fk_workflow_updated_by FOREIGN KEY (updated_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lead_workflow_history (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  lead_id BIGINT UNSIGNED NOT NULL,
  stage_key VARCHAR(50) NOT NULL,
  old_status VARCHAR(20) NULL,
  new_status VARCHAR(20) NOT NULL,
  note VARCHAR(1000) NULL,
  changed_by BIGINT UNSIGNED NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_workflow_history (lead_id, created_at),
  CONSTRAINT fk_workflow_history_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
  CONSTRAINT fk_workflow_history_user FOREIGN KEY (changed_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lead_document_profiles (
  lead_id BIGINT UNSIGNED PRIMARY KEY,
  aadhaar_number VARCHAR(12) NULL,
  pan_number VARCHAR(10) NULL,
  electricity_number VARCHAR(15) NULL,
  account_no VARCHAR(20) NULL,
  ifsc_code VARCHAR(11) NULL,
  bank_name VARCHAR(50) NULL,
  branch_name VARCHAR(50) NULL,
  updated_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_document_profile_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
  CONSTRAINT fk_document_profile_user FOREIGN KEY (updated_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lead_documents (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  lead_id BIGINT UNSIGNED NOT NULL,
  stage_key VARCHAR(50) NOT NULL DEFAULT 'document',
  category_key VARCHAR(50) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  stored_name VARCHAR(255) NULL,
  legacy_path VARCHAR(1000) NULL,
  mime_type VARCHAR(120) NULL,
  size_bytes BIGINT UNSIGNED NULL,
  uploaded_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_lead_document_category (lead_id,stage_key,category_key),
  INDEX idx_lead_documents_lead (lead_id,stage_key),
  CONSTRAINT fk_lead_documents_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
  CONSTRAINT fk_lead_documents_user FOREIGN KEY (uploaded_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lead_qualified_profiles (
  lead_id BIGINT UNSIGNED PRIMARY KEY,
  document_verified BOOLEAN NOT NULL DEFAULT FALSE,
  document_updated_pm BOOLEAN NOT NULL DEFAULT FALSE,
  document_updated_cm BOOLEAN NOT NULL DEFAULT FALSE,
  bank_loan_processed BOOLEAN NOT NULL DEFAULT FALSE,
  feasibility_approval_date DATE NULL,
  sanctioned_load DECIMAL(12,3) NULL,
  sub_division VARCHAR(255) NULL,
  approved_capacity DECIMAL(12,3) NULL,
  application_number VARCHAR(100) NULL,
  discom_user_id VARCHAR(100) NULL,
  jan_samarth_id VARCHAR(150) NULL,
  jan_samarth_bank VARCHAR(255) NULL,
  project_cost DECIMAL(15,2) NULL,
  pm_subsidy_amount DECIMAL(15,2) NULL,
  cm_subsidy_amount DECIMAL(15,2) NULL,
  updated_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_qualified_profile_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
  CONSTRAINT fk_qualified_profile_user FOREIGN KEY (updated_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS served_geographies (type ENUM('state','district') NOT NULL,source_id INT UNSIGNED NOT NULL,is_active BOOLEAN NOT NULL DEFAULT TRUE,updated_by BIGINT UNSIGNED NULL,updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,PRIMARY KEY(type,source_id),CONSTRAINT fk_served_updated_by FOREIGN KEY(updated_by) REFERENCES users(id)) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS app_settings (setting_key VARCHAR(100) PRIMARY KEY,setting_value TEXT NULL,category VARCHAR(40) NOT NULL,updated_by BIGINT UNSIGNED NULL,updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,CONSTRAINT fk_setting_updated_by FOREIGN KEY(updated_by) REFERENCES users(id)) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS payment_modes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lead_payments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  lead_id BIGINT UNSIGNED NOT NULL,
  payment_mode_id BIGINT UNSIGNED NULL,
  amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  transaction_id VARCHAR(500) NULL,
  payment_date DATE NULL,
  description TEXT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_lead_payments_lead (lead_id),
  INDEX idx_lead_payments_mode (payment_mode_id),
  CONSTRAINT fk_lead_payments_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
  CONSTRAINT fk_lead_payments_mode FOREIGN KEY (payment_mode_id) REFERENCES payment_modes(id) ON DELETE SET NULL,
  CONSTRAINT fk_lead_payments_creator FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lead_installation_details (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  lead_id BIGINT UNSIGNED NOT NULL UNIQUE,
  installer_id BIGINT UNSIGNED NULL,
  installation_date DATE NULL,
  inverter_manufacturer VARCHAR(150) NULL,
  inverter_capacity DECIMAL(10,3) NULL,
  inverter_quantity INT NOT NULL DEFAULT 0,
  inverter_total_capacity DECIMAL(10,3) NULL,
  pv_manufacturer VARCHAR(150) NULL,
  pv_capacity DECIMAL(10,3) NULL,
  pv_quantity INT NOT NULL DEFAULT 0,
  pv_total_capacity DECIMAL(10,3) NULL,
  updated_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_installation_installer (installer_id),
  CONSTRAINT fk_installation_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
  CONSTRAINT fk_installation_installer FOREIGN KEY (installer_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_installation_updater FOREIGN KEY (updated_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lead_followups (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  lead_id BIGINT UNSIGNED NOT NULL,
  type ENUM('note', 'call', 'meeting', 'email', 'status_change') NOT NULL DEFAULT 'note',
  title VARCHAR(150) NULL,
  notes TEXT NOT NULL,
  next_followup_at DATETIME NULL,
  created_by BIGINT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_followups_lead (lead_id),
  INDEX idx_followups_created (created_at),
  CONSTRAINT fk_followups_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
  CONSTRAINT fk_followups_user FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lead_conversion_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  lead_id BIGINT UNSIGNED NOT NULL,
  requested_by BIGINT UNSIGNED NOT NULL,
  reviewed_by BIGINT UNSIGNED NULL,
  note VARCHAR(500) NOT NULL,
  review_note VARCHAR(500) NULL,
  status ENUM('pending','approved','rejected','reverted') NOT NULL DEFAULT 'pending',
  reviewed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_conversion_request_lead_status (lead_id, status),
  CONSTRAINT fk_conversion_request_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
  CONSTRAINT fk_conversion_request_user FOREIGN KEY (requested_by) REFERENCES users(id),
  CONSTRAINT fk_conversion_review_user FOREIGN KEY (reviewed_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ticket_statuses (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  description TEXT NULL,
  status TINYINT NOT NULL DEFAULT 1,
  color VARCHAR(50) NOT NULL DEFAULT '#007bff',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at TIMESTAMP NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS tickets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  ticket_number VARCHAR(50) NOT NULL UNIQUE,
  client_id BIGINT UNSIGNED NULL,
  updated_by BIGINT UNSIGNED NULL,
  assigned_to BIGINT UNSIGNED NULL,
  assigned_by BIGINT UNSIGNED NULL,
  priority ENUM('Low', 'Medium', 'High', 'Urgent') NOT NULL DEFAULT 'Medium',
  category VARCHAR(100) NULL,
  sub_category VARCHAR(100) NULL,
  subject VARCHAR(255) NOT NULL,
  description TEXT NULL,
  next_follow_up DATETIME NULL,
  status INT NOT NULL DEFAULT 1,
  role_state_id INT UNSIGNED NULL,
  role_district_id INT UNSIGNED NULL,
  attachment VARCHAR(300) NULL,
  remarks TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at TIMESTAMP NULL,
  INDEX idx_tickets_number (ticket_number),
  INDEX idx_tickets_client (client_id),
  INDEX idx_tickets_assigned (assigned_to),
  INDEX idx_tickets_status (status),
  INDEX idx_tickets_priority (priority),
  INDEX idx_tickets_created (created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ticket_status_history (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  ticket_id BIGINT NOT NULL,
  old_status VARCHAR(100) NULL,
  new_status VARCHAR(100) NOT NULL,
  next_follow_up DATETIME NULL,
  updated_by BIGINT UNSIGNED NULL,
  old_notes TEXT NULL,
  new_notes TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at TIMESTAMP NULL,
  INDEX idx_tsh_ticket (ticket_id),
  INDEX idx_tsh_created (created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS fcm_tokens (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  token TEXT NOT NULL,
  platform VARCHAR(50) DEFAULT 'android',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_user_fcm (user_id),
  CONSTRAINT fk_fcm_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_fcm_user (user_id),
  INDEX idx_fcm_platform (platform)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS mobile_fcm_tokens (
  user_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  token TEXT NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_mobile_fcm_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

const fs = require('fs');
const path = require('path');

const filePath = 'C:/Users/pspc1/Downloads/duak_modified.sql';
const backupPath = 'C:/Users/pspc1/Downloads/duak_modified.bak.sql';

console.log('Reading duak_modified.sql...');
fs.copyFileSync(filePath, backupPath);
console.log('Backup created at', backupPath);

let content = fs.readFileSync(filePath, 'utf8');

// Ensure SET FOREIGN_KEY_CHECKS = 0 at top
if (!content.includes('SET FOREIGN_KEY_CHECKS = 0')) {
  content = "SET FOREIGN_KEY_CHECKS = 0;\nSET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';\n\n" + content;
}

// 1. Before every CREATE TABLE `xxx`, ensure DROP TABLE IF EXISTS `xxx`; exists
content = content.replace(/(?<!--\s*)CREATE TABLE `([^`]+)`/g, (match, tableName) => {
  return `DROP TABLE IF EXISTS \`${tableName}\`;\nCREATE TABLE \`${tableName}\``;
});

// 2. Fix system_notifications specifically so AUTO_INCREMENT and PRIMARY KEY are inline
// Check system_notifications CREATE TABLE block
const oldNotifCreate = `CREATE TABLE \`system_notifications\` (
  \`id\` bigint(20) UNSIGNED NOT NULL,
  \`recipient_user_id\` bigint(20) UNSIGNED NOT NULL,
  \`lead_id\` bigint(20) UNSIGNED DEFAULT NULL,
  \`ticket_id\` bigint(20) DEFAULT NULL,
  \`category\` enum('followup','workflow','system') COLLATE utf8mb4_unicode_ci NOT NULL,
  \`event_key\` varchar(120) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`title\` varchar(180) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`message\` varchar(600) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`url\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`scheduled_for\` datetime DEFAULT NULL,
  \`read_at\` datetime DEFAULT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`;

const newNotifCreate = `CREATE TABLE \`system_notifications\` (
  \`id\` bigint(20) UNSIGNED NOT NULL AUTO_INCREMENT,
  \`recipient_user_id\` bigint(20) UNSIGNED NOT NULL,
  \`lead_id\` bigint(20) UNSIGNED DEFAULT NULL,
  \`ticket_id\` bigint(20) DEFAULT NULL,
  \`category\` enum('followup','workflow','system') COLLATE utf8mb4_unicode_ci NOT NULL,
  \`event_key\` varchar(120) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`title\` varchar(180) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`message\` varchar(600) COLLATE utf8mb4_unicode_ci NOT NULL,
  \`url\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  \`scheduled_for\` datetime DEFAULT NULL,
  \`read_at\` datetime DEFAULT NULL,
  \`created_at\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uq_notification_recipient_event\` (\`recipient_user_id\`,\`event_key\`),
  KEY \`idx_notification_inbox\` (\`recipient_user_id\`,\`read_at\`,\`id\`),
  KEY \`fk_system_notification_lead\` (\`lead_id\`),
  KEY \`idx_notification_ticket\` (\`ticket_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`;

if (content.includes(oldNotifCreate)) {
  content = content.replace(oldNotifCreate, newNotifCreate);
  console.log('Replaced system_notifications CREATE TABLE with inline PRIMARY KEY & AUTO_INCREMENT');
} else {
  console.log('Note: exact oldNotifCreate string did not match, applying regex replacement...');
  content = content.replace(
    /CREATE TABLE `system_notifications` \([\s\S]*?\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;/,
    newNotifCreate
  );
  console.log('Regex replacement applied for system_notifications CREATE TABLE');
}

// 3. Remove the redundant ALTER TABLE system_notifications ADD PRIMARY KEY from the indexes section
content = content.replace(
  /ALTER TABLE `system_notifications`\s+ADD PRIMARY KEY \(`id`\),\s+ADD UNIQUE KEY `uq_notification_recipient_event` \(`recipient_user_id`,\s*`event_key`\)[^;]*;/gs,
  '-- ALTER TABLE `system_notifications` PRIMARY KEY already created inline'
);

// 4. Remove redundant AUTO_INCREMENT modify for system_notifications if present
content = content.replace(
  /ALTER TABLE `system_notifications`\s+MODIFY `id` bigint\(20\) UNSIGNED NOT NULL AUTO_INCREMENT[^;]*;/gs,
  '-- ALTER TABLE `system_notifications` AUTO_INCREMENT already set inline'
);

// Ensure SET FOREIGN_KEY_CHECKS = 1 at bottom
content += "\n\nSET FOREIGN_KEY_CHECKS = 1;\n";

fs.writeFileSync(filePath, content, 'utf8');
console.log('Successfully updated duak_modified.sql in Downloads!');

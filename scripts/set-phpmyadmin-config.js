const { execSync } = require('child_process');

const php = `<?php
$cfg['Export']['sql_drop_table'] = true;
$cfg['Export']['sql_auto_increment'] = true;
$cfg['Export']['sql_disable_fk'] = true;
$cfg['Export']['sql_create_table'] = true;
`;

execSync('docker exec -i phpmyadmin5 tee /etc/phpmyadmin/config.user.inc.php', { input: php });
console.log('phpMyAdmin export config updated successfully!');

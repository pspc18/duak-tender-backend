require('dotenv').config();
const mysql = require('mysql2/promise');
async function main() {
  const db = await mysql.createConnection({ host:process.env.DB_HOST, port:Number(process.env.DB_PORT||3306), user:process.env.DB_USER, password:process.env.DB_PASSWORD, database:process.env.DB_NAME });
  const definitions={email:'VARCHAR(255)',gender:'VARCHAR(20)',address:'TEXT',sub_district:'VARCHAR(255)',zip_code:'VARCHAR(10)',support_capacity:'DECIMAL(10,3)',discom_id:'INT',bank_loan_required:"ENUM('yes','no')"};
  const [columns]=await db.query('SHOW COLUMNS FROM leads');const existing=new Set(columns.map(x=>x.Field));for(const [name,type] of Object.entries(definitions))if(!existing.has(name))await db.query(`ALTER TABLE leads ADD COLUMN \`${name}\` ${type} NULL`);
  await db.query('ALTER TABLE leads MODIFY support_capacity DECIMAL(60,3) NULL');
  await db.query(`UPDATE leads SET email=NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.email')),'null'),gender=CASE WHEN LOWER(JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.gender'))) IN ('male','female','other') THEN LOWER(JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.gender'))) ELSE NULL END,address=NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.address')),'null'),sub_district=NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.sub_district_id')),'null'),zip_code=NULLIF(JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.zip_code')),'null'),support_capacity=CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.support_capacity')) REGEXP '^[0-9]+(\\.[0-9]+)?$' THEN JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.support_capacity')) ELSE NULL END,discom_id=CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.discom')) REGEXP '^[0-9]+$' THEN JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.discom')) ELSE NULL END,bank_loan_required=CASE WHEN LOWER(JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.bank_loan_required'))) IN ('yes','no') THEN LOWER(JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.bank_loan_required'))) ELSE NULL END WHERE legacy_data IS NOT NULL`);
  const [[count]]=await db.query('SELECT COUNT(*) total,SUM(consumer_no IS NOT NULL) consumers FROM leads');console.log(count);await db.end();
}
main().catch(error=>{console.error(error);process.exit(1)});

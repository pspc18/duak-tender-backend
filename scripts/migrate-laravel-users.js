require('dotenv').config();
const crypto = require('crypto');
const mysql = require('mysql2/promise');

const roleMap = { 1:'ADMIN',3:'DISTRICT_DISTRIBUTOR',4:'DEALER',5:'RM',8:'INSTALLER',9:'BANKER',13:'CLIENT' };
const profileKeys = {
  personal:['alternate_mobile','official_email','dob','gender','marital_status','father_name','mother_name','marriage_date','blood_group','address','aadhar','pan','pincode','consumer_no','driving_license'],
  employment:['department','designation','joining_date','resignation_date','salary_ctc','salary','target','emergency_contact_person','emergency_contact_number','pf_esi_number','branch_name','ifsc_code','bank_account','reporting_manager_id'],
  business:['dealer_firm_name','website','gst','sales_turnover','credit_limit','payment_terms','delivery_preferences','marketing_support','past_orders','product_dealt','support_capacity','discom','bank_loan_required'],
};
const pick = (row, keys) => Object.fromEntries(keys.filter((key) => row[key] !== null).map((key) => [key,row[key]]));
const jsonArray = (value) => { if (value === null || value === '') return []; if (Array.isArray(value)) return value.map(Number).filter(Boolean); try { const parsed=JSON.parse(value); return (Array.isArray(parsed)?parsed:[parsed]).map(Number).filter(Boolean); } catch (_) { return String(value).split(',').map(Number).filter(Boolean); } };

async function hasColumn(db, table, column) { const [rows]=await db.query('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME=?',[process.env.DB_NAME,table,column]); return rows.length>0; }
async function addColumn(db, table, column, definition) { if(!(await hasColumn(db,table,column))) await db.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`); }
async function dropUniqueIndex(db, table, column) { const [rows]=await db.query(`SHOW INDEX FROM \`${table}\` WHERE Column_name=? AND Non_unique=0`,[column]); for(const row of rows) if(row.Key_name!=='PRIMARY') await db.query(`ALTER TABLE \`${table}\` DROP INDEX \`${row.Key_name}\``); }

async function main() {
  const config={host:process.env.DB_HOST,port:Number(process.env.DB_PORT),user:process.env.DB_USER,password:process.env.DB_PASSWORD,dateStrings:true};
  const source=await mysql.createConnection({...config,database:process.env.LEGACY_DB_NAME||'duak_restructure_2'}); const target=await mysql.createConnection({...config,database:process.env.DB_NAME});
  await addColumn(target,'users','legacy_source_id','INT UNSIGNED NULL'); await addColumn(target,'users','legacy_unique_id','VARCHAR(255) NULL'); await addColumn(target,'users','legacy_parent_id','VARCHAR(200) NULL'); await addColumn(target,'users','legacy_role_id','INT NULL'); await addColumn(target,'users','legacy_emp_role_id','INT NULL'); await addColumn(target,'users','legacy_data','JSON NULL'); await addColumn(target,'user_profiles','legacy_source_id','INT UNSIGNED NULL');
  await dropUniqueIndex(target,'users','email'); await dropUniqueIndex(target,'users','phone'); await dropUniqueIndex(target,'user_profiles','username');
  await target.query('ALTER TABLE users MODIFY name VARCHAR(255) NULL, MODIFY email VARCHAR(255) NULL, MODIFY phone VARCHAR(100) NULL');
  const [legacyIndex]=await target.query("SHOW INDEX FROM users WHERE Key_name='uq_users_legacy_source'"); if(!legacyIndex.length) await target.query('ALTER TABLE users ADD UNIQUE KEY uq_users_legacy_source (legacy_source_id)');
  const [profileLegacyIndex]=await target.query("SHOW INDEX FROM user_profiles WHERE Key_name='idx_profiles_legacy_source'"); if(!profileLegacyIndex.length) await target.query('ALTER TABLE user_profiles ADD INDEX idx_profiles_legacy_source (legacy_source_id)');
  const [sourceUsers]=await source.query('SELECT * FROM users ORDER BY id'); const [roles]=await target.query('SELECT id,code FROM roles'); const roleIds=new Map(roles.map((r)=>[r.code,r.id]));
  await target.beginTransaction();
  try {
    const idMap=new Map(); const uniqueMap=new Map();
    for(const row of sourceUsers) {
      const roleCode=row.role_id===null&&row.emp_role_id ? 'EMPLOYEE' : roleMap[row.role_id]; if(!roleCode) throw new Error(`Unmapped role for source user ${row.id}: role=${row.role_id}, emp=${row.emp_role_id}`);
      const values=[crypto.randomUUID(),row.id,row.unique_id,row.parent_id,row.role_id,row.emp_role_id,JSON.stringify(row),roleIds.get(roleCode),row.name,row.email||null,row.mobile||null,row.password,Number(row.status)===1?'active':'inactive',row.created_at,row.updated_at,row.deleted_at];
      await target.query(`INSERT INTO users (public_id,legacy_source_id,legacy_unique_id,legacy_parent_id,legacy_role_id,legacy_emp_role_id,legacy_data,role_id,name,email,phone,password_hash,status,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE legacy_unique_id=VALUES(legacy_unique_id),legacy_parent_id=VALUES(legacy_parent_id),legacy_role_id=VALUES(legacy_role_id),legacy_emp_role_id=VALUES(legacy_emp_role_id),legacy_data=VALUES(legacy_data),role_id=VALUES(role_id),name=VALUES(name),email=VALUES(email),phone=VALUES(phone),password_hash=VALUES(password_hash),status=VALUES(status),created_at=VALUES(created_at),updated_at=VALUES(updated_at),deleted_at=VALUES(deleted_at)`,values);
      const [[mapped]]=await target.query('SELECT id FROM users WHERE legacy_source_id=?',[row.id]); idMap.set(row.id,mapped.id); if(row.unique_id) uniqueMap.set(String(row.unique_id),mapped.id);
      const username=row.userName||`legacy-user-${row.id}`; const geography={stateIds:jsonArray(row.role_state_id||row.state_id),districtIds:jsonArray(row.role_district_id||row.district_id),cityIds:jsonArray(row.role_city_id||row.city_id)};
      await target.query(`INSERT INTO user_profiles (user_id,username,legacy_source_id,profile_photo,personal_details,employment_details,business_details,geography) VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE username=VALUES(username),legacy_source_id=VALUES(legacy_source_id),profile_photo=VALUES(profile_photo),personal_details=VALUES(personal_details),employment_details=VALUES(employment_details),business_details=VALUES(business_details),geography=VALUES(geography)`,[mapped.id,username,row.id,row.image||null,JSON.stringify(pick(row,profileKeys.personal)),JSON.stringify(pick(row,profileKeys.employment)),JSON.stringify(pick(row,profileKeys.business)),JSON.stringify(geography)]);
    }
    let linked=0,unresolved=0;
    for(const row of sourceUsers) { const childId=idMap.get(row.id); const parentId=row.parent_id?uniqueMap.get(String(row.parent_id)):null; if(parentId){await target.query('UPDATE users SET parent_id=? WHERE id=?',[parentId,childId]);linked++;} else {await target.query('UPDATE users SET parent_id=NULL WHERE id=?',[childId]);if(row.parent_id)unresolved++;} }
    await target.commit();
    const [[summary]]=await target.query('SELECT COUNT(*) imported,SUM(deleted_at IS NOT NULL) deleted_count FROM users WHERE legacy_source_id IS NOT NULL');
    console.log(JSON.stringify({source:sourceUsers.length,imported:summary.imported,deleted:summary.deleted_count,parentLinks:linked,unresolvedParents:unresolved},null,2));
  } catch(error) { await target.rollback(); throw error; } finally { await source.end(); await target.end(); }
}
main().catch((error)=>{console.error(error);process.exit(1)});

require('dotenv').config();
const crypto=require('crypto');
const mysql=require('mysql2/promise');

async function main(){
  const base={host:process.env.DB_HOST,port:Number(process.env.DB_PORT),user:process.env.DB_USER,password:process.env.DB_PASSWORD};
  const source=await mysql.createConnection({...base,database:process.env.LEGACY_DB_NAME||'duak_restructure_2'});const target=await mysql.createConnection({...base,database:process.env.DB_NAME});
  const [legacyIdColumn]=await target.query("SHOW COLUMNS FROM leads LIKE 'legacy_source_id'");if(!legacyIdColumn.length)await target.query('ALTER TABLE leads ADD COLUMN legacy_source_id INT UNSIGNED NULL AFTER public_id');
  const [legacyDataColumn]=await target.query("SHOW COLUMNS FROM leads LIKE 'legacy_data'");if(!legacyDataColumn.length)await target.query('ALTER TABLE leads ADD COLUMN legacy_data JSON NULL AFTER legacy_source_id');
  const [index]=await target.query("SHOW INDEX FROM leads WHERE Key_name='uq_leads_legacy_source'");if(!index.length)await target.query('ALTER TABLE leads ADD UNIQUE KEY uq_leads_legacy_source (legacy_source_id)');
  const [leads]=await source.query('SELECT * FROM leads WHERE COALESCE(is_genuine,0)=0 ORDER BY id');
  const [users]=await target.query("SELECT id,legacy_source_id,legacy_unique_id,phone,JSON_UNQUOTE(JSON_EXTRACT(legacy_data,'$.unique_id')) raw_unique_id FROM users");
  const bySource=new Map(users.filter((u)=>u.legacy_source_id!=null).map((u)=>[Number(u.legacy_source_id),u.id]));const byUnique=new Map();for(const u of users){for(const value of [u.raw_unique_id,u.legacy_unique_id,u.phone])if(value&&!byUnique.has(String(value)))byUnique.set(String(value),u.id)}
  await target.beginTransaction();let imported=0;let unresolved=0;
  try{for(const lead of leads){const ownerId=byUnique.get(String(lead.lead_owner||''));const addedBy=bySource.get(Number(lead.added_by));const clientId=lead.client_id?bySource.get(Number(lead.client_id))||null:null;if(!ownerId||!addedBy){unresolved++;continue}
      await target.query(`INSERT INTO leads (public_id,legacy_source_id,legacy_data,name,phone,lead_owner_id,added_by,client_id,conversion_status,state_id,district_id,city_id,join_as,approval_status,lifecycle_status,created_at,updated_at,deleted_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'pending','open',?,?,?) ON DUPLICATE KEY UPDATE legacy_data=VALUES(legacy_data),name=VALUES(name),phone=VALUES(phone),lead_owner_id=VALUES(lead_owner_id),added_by=VALUES(added_by),client_id=VALUES(client_id),conversion_status=VALUES(conversion_status),state_id=VALUES(state_id),district_id=VALUES(district_id),city_id=VALUES(city_id),join_as=VALUES(join_as),created_at=VALUES(created_at),updated_at=VALUES(updated_at),deleted_at=VALUES(deleted_at)`,[crypto.randomUUID(),lead.id,JSON.stringify(lead),lead.name,lead.phone,ownerId,addedBy,clientId,Number(lead.is_client)===1?'client':'lead',lead.state_id,lead.district_id,lead.city_id,lead.join_as||null,lead.created_at||new Date(),lead.updated_at||lead.created_at||new Date(),lead.deleted_at]);imported++}
    await target.commit();
  }catch(error){await target.rollback();throw error}finally{await source.end();await target.end()}
  console.log(JSON.stringify({source:leads.length,imported,unresolved},null,2));
}
main().catch((error)=>{console.error(error);process.exit(1)});

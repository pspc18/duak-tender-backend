const crypto = require('crypto');
const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const TARGET_DB = 'duak_node';
const SOURCE_DB = 'duak_import_live';

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'rootpassword',
    multipleStatements: true,
  });

  console.log(`=== STARTING IMPORT OF PRODUCTS & SERIALS INTO ${TARGET_DB} ===`);

  try {
    await db.query('SET FOREIGN_KEY_CHECKS = 0');
    await db.query("SET SESSION sql_mode = ''");

    // 1. Verify source data
    const [srcCats] = await db.query(`SELECT * FROM ${SOURCE_DB}.product_categories ORDER BY id ASC`);
    console.log(`Found ${srcCats.length} categories in ${SOURCE_DB}`);

    const [srcProds] = await db.query(`SELECT * FROM ${SOURCE_DB}.products ORDER BY id ASC`);
    console.log(`Found ${srcProds.length} products in ${SOURCE_DB}`);

    const [srcSerials] = await db.query(`SELECT * FROM ${SOURCE_DB}.product_serials ORDER BY id ASC`);
    console.log(`Found ${srcSerials.length} serials in ${SOURCE_DB}`);

    // Map serial counts per product
    const serialCountMap = {};
    for (const s of srcSerials) {
      serialCountMap[s.product_id] = (serialCountMap[s.product_id] || 0) + 1;
    }

    // 2. Clear current product tables in target DB to avoid duplicates
    console.log('\nTruncating target tables before fresh import...');
    await db.query(`TRUNCATE TABLE ${TARGET_DB}.product_serials`);
    await db.query(`TRUNCATE TABLE ${TARGET_DB}.user_product_stock`);
    await db.query(`TRUNCATE TABLE ${TARGET_DB}.products`);
    await db.query(`TRUNCATE TABLE ${TARGET_DB}.product_categories`);

    // 3. Insert Product Categories
    console.log('\nInserting Product Categories...');
    for (const c of srcCats) {
      const code = c.name.toLowerCase().includes('inverter') ? 'inverter' : 'solar_panel';
      const sortOrder = c.name.toLowerCase().includes('inverter') ? 1 : 2;

      await db.query(`
        INSERT INTO ${TARGET_DB}.product_categories (
          id, name, code, description, measurement_type, unit_label,
          requires_serials, sort_order, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        c.id,
        c.name,
        code,
        c.description || null,
        'unit',
        'Nos',
        1,
        sortOrder,
        c.is_active !== null ? c.is_active : 1,
        c.created_at || new Date(),
        c.updated_at || new Date(),
      ]);
      console.log(`  Inserted category ${c.id}: ${c.name} (${code})`);
    }

    // Map product categories for quick lookup
    const prodCatMap = {};
    for (const p of srcProds) {
      prodCatMap[p.id] = p.category_id;
    }

    // 4. Insert Products
    console.log('\nInserting Products...');
    for (const p of srcProds) {
      const qty = serialCountMap[p.id] || 0;
      const brand = p.brand || (p.category_id === 10 ? 'Duak Energy Pvt Ltd' : 'Duak Solar');
      let wattCap = p.watt_capacity;
      if (!wattCap && p.model_no) {
        if (p.model_no.includes('3')) wattCap = '3.00';
        else if (p.model_no.includes('5')) wattCap = '5.00';
      }

      await db.query(`
        INSERT INTO ${TARGET_DB}.products (
          id, public_id, name, sale_type, category_id, single_qty, qty,
          watt_capacity, brand, model_no, hsn_code, gst_rate, unit_price,
          reorder_level, is_active, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        p.id,
        crypto.randomUUID(),
        p.name,
        'single',
        p.category_id,
        1,
        qty,
        wattCap || null,
        brand,
        p.model_no || null,
        '8541', // solar/inverter HSN code
        12.00,  // standard GST
        0.00,
        p.reorder_level || 5,
        p.is_active !== null ? p.is_active : 1,
        1,      // Admin created_by
        p.created_at || new Date(),
        p.updated_at || new Date(),
      ]);
      console.log(`  Inserted product ${p.id}: ${p.name} (Cat: ${p.category_id}, Serials: ${qty})`);
    }

    // 5. Insert Serials (Admin in_stock)
    console.log('\nInserting Product Serials in batches...');
    const ADMIN_USER_ID = 1;
    const ADMIN_ROLE_ID = 1;
    const batchSize = 200;

    for (let i = 0; i < srcSerials.length; i += batchSize) {
      const chunk = srcSerials.slice(i, i + batchSize);
      const values = [];
      const placeholders = [];

      for (const s of chunk) {
        placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        const catId = prodCatMap[s.product_id] || (s.product_id === 7 ? 11 : 10);
        const wYears = (s.warranty_years !== null && s.warranty_years !== undefined) ? Number(s.warranty_years) : 5.00;

        values.push(
          s.id,
          s.product_id,
          catId,
          s.serial_no,
          s.pallet_id || null,
          wYears,
          'years',
          wYears,
          ADMIN_USER_ID,         // current_owner_id = 1
          ADMIN_ROLE_ID,         // current_owner_role_id = 1
          null,                  // lead_id = NULL (admin instock)
          'in_stock',            // status = in_stock
          'In stock with Admin', // remarks
          ADMIN_USER_ID,         // created_by = 1
          s.created_at || new Date(),
          s.updated_at || new Date()
        );
      }

      await db.query(`
        INSERT INTO ${TARGET_DB}.product_serials (
          id, product_id, category_id, serial_no, pallet_no,
          warranty_years, warranty_unit, warranty_value,
          current_owner_id, current_owner_role_id, lead_id, status, remarks,
          created_by, created_at, updated_at
        ) VALUES ${placeholders.join(', ')}
      `, values);

      console.log(`  Inserted serial batch ${i + 1} to ${Math.min(i + batchSize, srcSerials.length)}`);
    }

    // 6. Update user_product_stock for Admin (user_id = 1)
    console.log('\nUpdating user_product_stock for Admin...');
    for (const p of srcProds) {
      const qty = serialCountMap[p.id] || 0;
      await db.query(`
        INSERT INTO ${TARGET_DB}.user_product_stock (
          user_id, product_id, quantity, created_at, updated_at
        ) VALUES (?, ?, ?, NOW(), NOW())
      `, [ADMIN_USER_ID, p.id, qty]);
      console.log(`  Admin stock for product ${p.id} set to ${qty}`);
    }

    console.log('\n=== IMPORT COMPLETED SUCCESSFULLY ===');
  } catch (err) {
    console.error('Error during import:', err);
    throw err;
  } finally {
    await db.query('SET FOREIGN_KEY_CHECKS = 1');
    await db.end();
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});

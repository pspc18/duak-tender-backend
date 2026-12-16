const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const { z } = require("zod");
const pool = require("../config/db");
const asyncHandler = require("../utils/asyncHandler");
const { authorize } = require("../middleware/authorize");
const audit = require("../services/audit");
const { absoluteUploadUrl, normalizeUploadPath } = require("../services/storage");
const router = express.Router();
const logoDirectory = path.join(__dirname, "../../uploads/settings");
fs.mkdirSync(logoDirectory, { recursive: true });
const logoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, done) => done(null, logoDirectory),
    filename: (_req, file, done) =>
      done(null, `logo-${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, done) =>
    ["image/png", "image/jpeg", "image/webp"].includes(file.mimetype)
      ? done(null, true)
      : done(Object.assign(new Error("Logo must be a PNG, JPG or WEBP image"), { status: 422 })),
});
router.use(authorize("settings.manage"));
const financialYear = () => {
  const d = new Date(),
    y = d.getFullYear(),
    m = d.getMonth() + 1;
  return m >= 4
    ? `${y}-${String(y + 1).slice(-2)}`
    : `${y - 1}-${String(y).slice(-2)}`;
};
router.get(
  "/states",
  asyncHandler(async (req, res) => {
    const [states] = await pool.query(
      `SELECT s.id,s.name,COALESCE(ss.is_active,1) is_active,COUNT(d.id) district_count,SUM(COALESCE(sd.is_active,1)) active_districts FROM geographic_states s LEFT JOIN served_geographies ss ON ss.type='state' AND ss.source_id=s.id LEFT JOIN geographic_districts d ON d.state_id=s.id LEFT JOIN served_geographies sd ON sd.type='district' AND sd.source_id=d.id GROUP BY s.id,s.name,ss.is_active ORDER BY s.name`,
    );
    res.json({ items: states });
  }),
);
router.get(
  "/states/:id/districts",
  asyncHandler(async (req, res) => {
    const [items] = await pool.query(
      `SELECT d.id,d.name,COALESCE(sg.is_active,1) is_active FROM geographic_districts d LEFT JOIN served_geographies sg ON sg.type='district' AND sg.source_id=d.id WHERE d.state_id=? ORDER BY d.name`,
      [Number(req.params.id)],
    );
    res.json({ items });
  }),
);
router.put(
  "/geography/:type/:id",
  asyncHandler(async (req, res) => {
    const type = z.enum(["state", "district"]).parse(req.params.type),
      id = z.coerce.number().int().positive().parse(req.params.id),
      { active } = z.object({ active: z.boolean() }).parse(req.body);
    const c = await pool.getConnection();
    try {
      await c.beginTransaction();
      await c.query(
        "INSERT INTO served_geographies (type,source_id,is_active,updated_by) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE is_active=VALUES(is_active),updated_by=VALUES(updated_by)",
        [type, id, active, req.user.id],
      );
      if (type === "state")
        await c.query(
          `INSERT INTO served_geographies(type,source_id,is_active,updated_by) SELECT 'district',id,?,? FROM geographic_districts WHERE state_id=? ON DUPLICATE KEY UPDATE is_active=VALUES(is_active),updated_by=VALUES(updated_by)`,
          [active ? 1 : 0, req.user.id, id],
        );
      await audit(
        req.user.id,
        "settings.geography_updated",
        type,
        id,
        { active },
        req,
        c,
      );
      await c.commit();
      req.app.locals.broadcast({type:'settings.changed',action:'geography.updated',geographyType:type,sourceId:id});
      res.json({
        message: `${type} ${active ? "enabled" : "disabled"} successfully`,
      });
    } catch (e) {
      await c.rollback();
      throw e;
    } finally {
      c.release();
    }
  }),
);
const financeDefaults = {
  offer: {
    prefix: "OFF-",
    suffix: "",
    padding: 4,
    autoRestart: true,
    notifyFirebase: true,
    notifyWhatsapp: false,
  },
  invoice: {
    prefix: "INV-",
    suffix: "",
    padding: 4,
    autoRestart: true,
    notifyFirebase: true,
    notifyWhatsapp: true,
  },
};
const bankDefaults = {
  bankName: "HDFC Bank Ltd",
  accountNo: "50200089123849",
  ifscCode: "HDFC0001234",
  branchName: "Jaipur Central",
  upiId: "",
  termsAndConditions:
    "1. Goods once sold will be serviced under standard manufacturer warranty. 2. Payment due on receipt.",
};
async function financeData() {
  const [rows] = await pool.query(
    "SELECT setting_key,setting_value FROM app_settings WHERE category='financial'",
  );
  const values = Object.fromEntries(
    rows.map((x) => [x.setting_key, x.setting_value]),
  );
  const fy = financialYear();
  const result = { fy };
  for (const type of ["offer", "invoice"]) {
    const d = { ...financeDefaults[type] };
    for (const [key, value] of Object.entries(d)) {
      const dbKey = `${type}_${key.replace(/[A-Z]/g, (x) => "_" + x.toLowerCase())}`;
      if (values[dbKey] !== undefined)
        d[key] = ["autoRestart", "notifyFirebase", "notifyWhatsapp"].includes(
          key,
        )
          ? values[dbKey] === "1"
          : key === "padding"
            ? Number(values[dbKey])
            : values[dbKey];
    }
    const counterKey = d.autoRestart
      ? `${type}_counter_${fy.replace("-", "_")}`
      : `${type}_counter`;
    const [[counter]] = await pool.query(
      "SELECT value FROM financial_counters WHERE `key`=?",
      [counterKey],
    );
    d.currentCounter = Number(counter?.value || 0);
    d.nextPreview = `${d.prefix}/${fy}/${String(d.currentCounter + 1).padStart(d.padding, "0")}${d.suffix || ""}`;
    result[type] = d;
  }
  result.bank = {
    bankName: values.bank_name || values.bankName || bankDefaults.bankName,
    accountNo: values.account_no || values.account_number || values.accountNo || bankDefaults.accountNo,
    ifscCode: values.ifsc_code || values.ifscCode || bankDefaults.ifscCode,
    branchName: values.branch_name || values.branch || values.branchName || bankDefaults.branchName,
    upiId: values.upi_id !== undefined ? values.upi_id : (values.upiId !== undefined ? values.upiId : ""),
    termsAndConditions: values.terms_and_conditions || values.termsAndConditions || bankDefaults.termsAndConditions,
  };
  return result;
}
router.get(
  "/financial",
  asyncHandler(async (_req, res) => res.json(await financeData())),
);
router.put(
  "/financial/:type",
  asyncHandler(async (req, res) => {
    const type = z.enum(["offer", "invoice", "bank"]).parse(req.params.type);
    const c = await pool.getConnection();
    try {
      await c.beginTransaction();

      if (type === "bank") {
        const input = z
          .object({
            bankName: z.string().trim().max(100).default(""),
            accountNo: z.string().trim().max(50).default(""),
            ifscCode: z.string().trim().max(30).default(""),
            branchName: z.string().trim().max(100).default(""),
            upiId: z.string().trim().max(100).default("").optional().nullable().transform(v => v || ""),
            termsAndConditions: z.string().trim().max(2000).default(""),
          })
          .parse(req.body);

        const keysToSave = [
          ["bank_name", input.bankName],
          ["account_no", input.accountNo],
          ["account_number", input.accountNo],
          ["ifsc_code", input.ifscCode],
          ["branch_name", input.branchName],
          ["branch", input.branchName],
          ["upi_id", input.upiId],
          ["terms_and_conditions", input.termsAndConditions],
        ];

        for (const [key, val] of keysToSave) {
          await c.query(
            "INSERT INTO app_settings(setting_key,setting_value,category,updated_by) VALUES (?,?,'financial',?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_by=VALUES(updated_by)",
            [key, String(val ?? ""), req.user.id],
          );
        }

        await audit(
          req.user.id,
          "settings.financial_bank_updated",
          "financial",
          "bank",
          input,
          req,
          c,
        );
        await c.commit();
        if (req.app.locals.broadcast) {
          req.app.locals.broadcast({
            type: "settings.changed",
            action: "financial.bank_updated",
          });
        }
        return res.json({ message: "Bank & payment details saved successfully" });
      }

      const input = z
        .object({
          prefix: z.string().trim().min(1).max(20),
          suffix: z.string().trim().max(20).default(""),
          padding: z.coerce.number().int().min(1).max(10),
          autoRestart: z.boolean(),
          notifyFirebase: z.boolean(),
          notifyWhatsapp: z.boolean(),
          startCounter: z.coerce.number().int().min(1).optional(),
        })
        .parse(req.body);

      for (const [name, value] of Object.entries(input)) {
        if (name === "startCounter") continue;
        const key = `${type}_${name.replace(/[A-Z]/g, (x) => "_" + x.toLowerCase())}`;
        await c.query(
          "INSERT INTO app_settings(setting_key,setting_value,category,updated_by) VALUES (?,?,'financial',?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_by=VALUES(updated_by)",
          [
            key,
            typeof value === "boolean" ? (value ? "1" : "0") : String(value),
            req.user.id,
          ],
        );
      }
      if (input.startCounter) {
        const fy = financialYear(),
          counterKey = input.autoRestart
            ? `${type}_counter_${fy.replace("-", "_")}`
            : `${type}_counter`;
        await c.query(
          "INSERT INTO financial_counters(`key`,`value`) VALUES (?,?) ON DUPLICATE KEY UPDATE `value`=VALUES(`value`)",
          [counterKey, input.startCounter - 1],
        );
      }
      await audit(
        req.user.id,
        "settings.financial_updated",
        "financial",
        type,
        input,
        req,
        c,
      );
      await c.commit();
      res.json({ message: `${type} settings saved` });
    } catch (e) {
      await c.rollback();
      throw e;
    } finally {
      c.release();
    }
  }),
);
const webSchema = z.object({
  companyName: z.string().trim().max(200).optional().default(""),
  email: z.string().trim().max(200).optional().default(""),
  mobile: z.string().trim().max(20).optional().default(""),
  phone: z.string().trim().max(20).optional().default(""),
  stateId: z.coerce.number().int().optional().default(0),
  cityId: z.coerce.number().int().optional().default(0),
  address: z.string().trim().max(500).optional().default(""),
  gstin: z.string().trim().max(30).optional().default(""),
  cin: z.string().trim().max(30).optional().default(""),
  pan: z.string().trim().max(20).optional().default(""),
  udyam: z.string().trim().max(50).optional().default(""),
  stateCode: z.string().trim().max(10).optional().default(""),
  app_version: z.string().trim().max(30).optional().default("1.4.0"),
  force_update: z.union([z.boolean(), z.string()]).optional().default(false),
  update_title: z.string().trim().max(200).optional().default("App Update Available! 🚀"),
  update_message: z.string().trim().max(1000).optional().default("A new version of Duak Energy Pvt. Ltd. app is available. Please update to enjoy latest features and improvements."),
  playstore_url: z.string().trim().max(500).optional().default("https://play.google.com/store/apps/details?id=com.duakenergy"),
  appstore_url: z.string().trim().max(500).optional().default("https://apps.apple.com/app/idcom.duakenergy"),
  logoUrl: z.string().trim().max(1000).optional().default(""),
});
router.get(
  "/cities",
  asyncHandler(async (req, res) => {
    const stateId = z.coerce.number().int().positive().parse(req.query.stateId);
    const [items] = await pool.query(
      `SELECT DISTINCT c.id,c.name FROM geographic_cities c JOIN geographic_districts d ON d.id=c.district_id LEFT JOIN served_geographies ss ON ss.type='state' AND ss.source_id=d.state_id LEFT JOIN served_geographies sd ON sd.type='district' AND sd.source_id=d.id WHERE d.state_id=? AND COALESCE(ss.is_active,1)=1 AND COALESCE(sd.is_active,1)=1 ORDER BY c.name`,
      [stateId],
    );
    res.json({ items });
  }),
);
router.get(
  ["/web", "/mobile", "/app-version"],
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      "SELECT setting_key,setting_value FROM app_settings WHERE category IN ('web', 'mobile')",
    );
    const item = rows.length ? Object.fromEntries(rows.map((x) => [x.setting_key, x.setting_value])) : {};
    item.companyName = item.companyName || item.company_name || "Duak Energy Pvt Ltd";
    item.email = item.email || item.company_email || "";
    item.mobile = item.mobile || "";
    item.phone = item.phone || item.company_phone || "";
    item.stateId = Number(item.stateId || 0);
    item.cityId = Number(item.cityId || 0);
    item.address = item.address || item.company_address || "";
    item.gstin = item.gstin || item.company_gstin || "";
    item.cin = item.cin || "";
    item.pan = item.pan || "";
    item.udyam = item.udyam || item.company_udyam || "";
    item.stateCode = item.stateCode || item.state_code || "";
    item.app_version = item.app_version || "1.4.0";
    item.force_update = item.force_update === "1" || item.force_update === "true" || item.force_update === true;
    item.update_title = item.update_title || "App Update Available! 🚀";
    item.update_message = item.update_message || "A new version of Duak Energy Pvt. Ltd. app is available. Please update to enjoy latest features and improvements.";
    item.playstore_url = item.playstore_url || item.store_url || "https://play.google.com/store/apps/details?id=com.duakenergy";
    item.appstore_url = item.appstore_url || "https://apps.apple.com/app/idcom.duakenergy";
    const rawLogo = item.logoUrl || item.logo_url || item.logo || item.company_logo || "";
    item.logoUrl = rawLogo ? absoluteUploadUrl(req, rawLogo) : "";
    res.json({ item });
  }),
);
router.put(
  ["/web", "/mobile", "/app-version"],
  logoUpload.single("logo"),
  asyncHandler(async (req, res) => {
    const input = webSchema.parse(req.body), c = await pool.getConnection();
    try {
      await c.beginTransaction();
      if (input.cityId && input.stateId) {
        const [[location]] = await c.query(
          `SELECT c.id FROM geographic_cities c JOIN geographic_districts d ON d.id=c.district_id LEFT JOIN served_geographies ss ON ss.type='state' AND ss.source_id=d.state_id LEFT JOIN served_geographies sd ON sd.type='district' AND sd.source_id=d.id WHERE c.id=? AND d.state_id=? AND COALESCE(ss.is_active,1)=1 AND COALESCE(sd.is_active,1)=1 LIMIT 1`,
          [input.cityId, input.stateId],
        );
        if (!location) throw Object.assign(new Error("Select a city from an active service state"), { status: 422 });
      }
      if (req.file) {
        input.logoUrl = normalizeUploadPath(`settings/${req.file.filename}`);
      } else if (input.logoUrl) {
        input.logoUrl = normalizeUploadPath(input.logoUrl) || input.logoUrl;
      }

      // Normalize boolean force_update
      const forceUpdateBool = input.force_update === true || input.force_update === "true" || input.force_update === "1";

      for (const [key, value] of Object.entries(input)) {
        if (key === 'logoUrl' && !value) continue;
        const cat = ['app_version', 'force_update', 'update_title', 'update_message', 'playstore_url', 'appstore_url'].includes(key) ? 'mobile' : 'web';
        const strVal = key === 'force_update' ? (forceUpdateBool ? 'true' : 'false') : String(value ?? '');
        await c.query(
          "INSERT INTO app_settings(setting_key,setting_value,category,updated_by) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_by=VALUES(updated_by)",
          [key, strVal, cat, req.user.id],
        );
      }

      let finalLogoUrl = input.logoUrl;
      if (!finalLogoUrl) {
        const [[existingLogo]] = await c.query(
          "SELECT setting_value FROM app_settings WHERE setting_key IN ('logoUrl', 'logo', 'logo_url', 'company_logo') AND setting_value IS NOT NULL AND setting_value != '' ORDER BY updated_at DESC LIMIT 1"
        );
        finalLogoUrl = existingLogo?.setting_value || '';
        input.logoUrl = finalLogoUrl;
      }

      if (finalLogoUrl) {
        for (const aliasKey of ['logo', 'logo_url', 'company_logo', 'logoUrl']) {
          await c.query(
            "INSERT INTO app_settings(setting_key,setting_value,category,updated_by) VALUES (?,?,'web',?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_by=VALUES(updated_by)",
            [aliasKey, finalLogoUrl, req.user.id]
          );
        }
      }

      // Also ensure mobile aliases exist
      await c.query(
        "INSERT INTO app_settings(setting_key,setting_value,category,updated_by) VALUES ('store_url',?,'mobile',?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_by=VALUES(updated_by)",
        [input.playstore_url || 'https://play.google.com/store/apps/details?id=com.duakenergy', req.user.id]
      );

      const billingAliases = {
        company_name: input.companyName,
        company_address: input.address,
        company_gstin: input.gstin,
        company_email: input.email,
        company_phone: input.phone || input.mobile,
        company_udyam: input.udyam,
        udyam: input.udyam,
        state_code: input.stateCode,
        stateCode: input.stateCode,
        pan: input.pan,
      };
      for (const [key,value] of Object.entries(billingAliases)) await c.query(
        "INSERT INTO app_settings(setting_key,setting_value,category,updated_by) VALUES (?,?,'web',?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_by=VALUES(updated_by)",
        [key,String(value || ''),req.user.id]
      );
      await audit(
        req.user.id,
        "settings.web_updated",
        "settings",
        "web",
        null,
        req,
        c,
      );
      await c.commit();

      // Realtime Broadcast to WebSocket & Mobile Clients
      req.app.locals.broadcast?.({
        type: 'settings.changed',
        action: 'version.updated',
        app_version: input.app_version,
        latest_version: input.app_version,
        force_update: forceUpdateBool,
        title: input.update_title,
        message: input.update_message,
        store_url: input.playstore_url,
        logo: finalLogoUrl ? absoluteUploadUrl(req, finalLogoUrl) : '',
        logoUrl: finalLogoUrl ? absoluteUploadUrl(req, finalLogoUrl) : '',
      });

      res.json({
        message: "Settings saved successfully",
        item: {
          ...input,
          force_update: forceUpdateBool,
          logoUrl: finalLogoUrl ? absoluteUploadUrl(req, finalLogoUrl) : ''
        }
      });
    } catch (e) {
      await c.rollback();
      if (req.file?.path) fs.rm(req.file.path, { force: true }, () => {});
      throw e;
    } finally {
      c.release();
    }
  }),
);
module.exports = router;

const { isValidPdf } = require("../utils/pdfValidation");
const axios = require("axios");
const mongoose = require("mongoose");
const CreditReport = require("../models/CreditReport");
const Setting = require("../models/Setting");
const Franchise = require("../models/Franchise");
const { scopeFilter, ownsFranchise } = require("../utils/franchiseScope");
const ReportDownload = require("../models/ReportDownload");
const PanBlock = require("../models/PanBlock");
const { findActivePrefillLock, lockedMessage } = require("./prefillMatchController");
const Joi = require("joi");
const fs = require("fs");
const path = require("path");
const { sendCreditReportEmail } = require("../utils/emailService");
const whatsappService = require("../utils/whatsappService");
const googleSheetsService = require("../utils/googleSheetsService");
const surepassClient = require("../utils/surepassApiClient");
const finpassClient = require("../utils/finpassClient");
const finpassCibilPdf = require("../utils/finpassCibilPdf");
const indiconnectClient = require("../utils/indiconnectApiClient");
const digiApiClient = require("../utils/digiApiClient");
const { generateCibilPdf } = require("../utils/cibilPdfService");
const crifStyledPdf = require("../templates/crifReport.template");
const experianCirPdf = require("../utils/experianCirPdf");
const generateExperianPdf = require("../utils/generateExperianPdf");

// const puppeteer = require("puppeteer");

// Validation schema for credit check
const creditCheckSchema = Joi.object({
  name: Joi.string().min(2).max(100).required().messages({
    "string.min": "Customer name must be at least 2 characters long",
    "string.max": "Customer name must be less than 100 characters long",
    "any.required": "Customer name is required",
  }),
  mobile: Joi.string()
    .pattern(/^[0-9]{10}$/)
    .required()
    .messages({
      "string.pattern.base": "Mobile number must be exactly 10 digits",
      "any.required": "Mobile number is required",
    }),
  email: Joi.string().email().messages({
    "string.email": "Please provide a valid email address",
  }),
  personId: Joi.string().optional(),
  bureau: Joi.string()
    .valid(
      "equifax",
      "experian",
      "cibil",
      "crif",
      "cibil-ongrid",
      "cibil-surepass",
    )
    .default("cibil")
    .messages({
      "any.only":
        "Please select a valid credit bureau (equifax, experian, cibil, crif, )",
    }),
  cibilApiType: Joi.string()
    .valid("indiconnect", "digi", "surepass", "finpass", "ongrid")
    .optional()
    .default("indiconnect")
    .messages({
      "any.only": "cibilApiType must be indiconnect, digi, surepass or finpass",
    }),
  crifApiType: Joi.string()
    .valid("indiconnect", "surepass", "finpass")
    .optional()
    .default("indiconnect")
    .messages({
      "any.only": "crifApiType must be indiconnect, surepass or finpass",
    }),
  experianApiType: Joi.string()
    .valid("indiconnect", "surepass", "finpass")
    .optional()
    .default("indiconnect")
    .messages({
      "any.only": "experianApiType must be indiconnect, surepass or finpass",
    }),
  equifaxApiType: Joi.string()
    .valid("surepass", "finpass")
    .optional()
    .default("surepass")
    .messages({
      "any.only": "equifaxApiType must be surepass or finpass",
    }),
  // Fields for all bureaus
  pan: Joi.string().optional(),
  aadhaar: Joi.string().optional(),
  dob: Joi.date().optional(),
  gender: Joi.string().optional(),
  occupation: Joi.string().optional(),
  city: Joi.string().optional(),
  state: Joi.string().optional(),
  language: Joi.string().optional(),
  // Equifax specific fields
  id_number: Joi.string().optional(),
  id_type: Joi.string().valid("pan", "aadhaar").optional(),
  // Experian Soft-Pull requires pincode (+ dob above)
  pincode: Joi.string()
    .pattern(/^[0-9]{6}$/)
    .optional()
    .messages({
      "string.pattern.base": "Pincode must be exactly 6 digits",
    }),
})
  // Custom validation for Equifax - requires either pan/aadhaar or id_number/id_type
  .custom((value, helpers) => {
    if (value.bureau === "equifax") {
      // Either provide traditional identification (pan or aadhaar)
      // OR provide Equifax-specific identification (id_number and id_type)
      const hasTraditionalId = value.pan || value.aadhaar;
      const hasEquifaxSpecificId = value.id_number && value.id_type;

      if (!hasTraditionalId && !hasEquifaxSpecificId) {
        return helpers.error("any.custom", {
          message:
            "For Equifax bureau, either PAN/Aadhaar must be provided or id_number and id_type must be provided",
        });
      }
    }
    return value;
  });

// Helper function to get Surepass API key value directly
const getSurepassApiKeyValue = async () => {
  try {
    const setting = await Setting.findOne({ key: "surepass_api_key" });
    return setting ? setting.value : process.env.SUREPASS_API_KEY;
  } catch (error) {
    console.error("Error fetching Surepass API key:", error);
    return null;
  }
};

// Helper: is this bureau routed to IndiConnect CIBIL? (franchise-first cutover)
const isIndiconnectCibilBureau = (bureau) =>
  ["cibil-ongrid", "cibil-surepass"].includes(bureau);

// IndiConnect credentials: DB Setting first, env fallback (same pattern as Surepass)
const getIndiconnectValue = async (key, envKey) => {
  try {
    const setting = await Setting.findOne({ key });
    if (setting && setting.value) return setting.value;
  } catch (e) {
    console.error(`Error fetching Setting ${key}:`, e.message);
  }
  return process.env[envKey] || null;
};

const getIndiconnectConfig = async (bureau = "cibil") => {
  const pickEnv = (keys) => {
    for (const k of keys) {
      if (process.env[k]) return process.env[k];
    }
    return null;
  };
  const providerKeys =
    bureau === "crif"
      ? ["INDICONNECT_CRIF_PROVIDER_CODE", "INDICONNECT_PROVIDERCODE"]
      : bureau === "experian"
        ? ["INDICONNECT_EXPERIAN_PROVIDER_CODE", "INDICONNECT_PROVIDERCODE"]
        : bureau === "pan"
          ? ["INDICONNECT_PAN_PROVIDER_CODE", "INDICONNECT_PROVIDERCODE", "INDICONNECT_CRIF_PROVIDER_CODE",]
          : ["INDICONNECT_CIBIL_PROVIDER_CODE", "INDICONNECT_PROVIDERCODE"];
  const endpointKeys =
    bureau === "crif"
      ? ["INDICONNECT_CRIF_ENDPOINT", "INDICONNECT_EXPERIAN_ENDPOINT"]
      : bureau === "experian"
        ? ["INDICONNECT_EXPERIAN_ENDPOINT", "INDICONNECT_CRIF_ENDPOINT"]
        : bureau === "pan"
          ? ["INDICONNECT_PAN_ENDPOINT", "INDICONNECT_CIBIL_ENDPOINT"]
          : ["INDICONNECT_CIBIL_ENDPOINT", "INDICONNECT_EXPERIAN_ENDPOINT"];
  const settingKey =
    bureau === "crif"
      ? "indiconnect_crif_provider_code"
      : bureau === "experian"
        ? "indiconnect_experian_provider_code"
        : bureau === "pan"
          ? "indiconnect_pan_provider_code"
          : "indiconnect_cibil_provider_code";
  return {
    baseUrl: process.env.INDICONNECT_BASE_URL,
    serviceKey:
      (await getIndiconnectValue(
        "indiconnect_service_key",
        "INDICONNECT_SERVICE_KEY",
      )) || null,
    auth:
      (await getIndiconnectValue("indiconnect_auth", "INDICONNECT_AUTH")) ||
      (() => {
        const indc =
          process.env.INDICONNECT_SECRET_KEY ||
          process.env.INDICONNECT_INDC_KEY ||
          "";
        const ac = process.env.INDICONNECT_ACCESS_KEY || "";
        return indc && ac ? `x-api-access ${indc}:${ac}` : null;
      })(),
    providerCode:
      (await getIndiconnectValue(settingKey, settingKey.toUpperCase())) ||
      pickEnv(providerKeys) ||
      null,
    endpoint: pickEnv(endpointKeys) || "/idverifygr/verification",
  };
};

const getIndiconnectCibilConfig = async () => getIndiconnectConfig("cibil");

// Digi CIBIL credentials: DB Setting first, env fallback (same pattern as IndiConnect)
const getDigiValue = async (key, envKey) => {
  try {
    const setting = await Setting.findOne({ key });
    if (setting && setting.value) return setting.value;
  } catch (e) {
    console.error(`Error fetching Setting ${key}:`, e.message);
  }
  return process.env[envKey] || null;
};

const getDigiConfig = async () => ({
  baseUrl: (
    (await getDigiValue("digi_base_url", "DIGI_BASE_URL")) || ""
  ).replace(/\/$/, ""),
  partnerId: await getDigiValue("digi_partner_id", "DIGI_PARTNER_ID"),
  secretKey: await getDigiValue("digi_secret_key", "DIGI_SECRET_KEY"),
  endpoint:
    (await getDigiValue("digi_endpoint", "DIGI_ENDPOINT")) ||
    digiApiClient.DIGI_DEFAULT_ENDPOINT,
});

// Shared Experian Soft-Pull runner (Credit Bureau_S).
// Throws { statusCode, body } on credential/config/provider failures so
// callers stay lean. Returns { parsed, response } on usable results.
const runExperianSoftPull = async ({
  firstName,
  lastName,
  mobile,
  panNumber,
  dob,
  pincode,
  consentIp,
}) => {
  const fail = (statusCode, message, extra = {}) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    err.body = { message, ...extra };
    throw err;
  };
  const cfg = await getIndiconnectConfig("experian");
  if (!cfg.serviceKey || !cfg.auth || !cfg.providerCode) {
    fail(
      500,
      "IndiConnect Experian credentials not configured (service-key / auth / provider code)",
    );
  }
  const appId = await getIndiconnectValue(
    "indiconnect_experian_app_id",
    "INDICONNECT_EXPERIAN_MY_APP_ID",
  );
  if (!appId) {
    fail(500, "IndiConnect Experian app id (myAppId) not configured");
  }
  const ep = cfg.endpoint.startsWith("/") ? cfg.endpoint : `/${cfg.endpoint}`;
  const url = `${cfg.baseUrl}${ep}`;
  const query = indiconnectClient.buildExperianSpQuery({
    firstName,
    lastName,
    mobile,
    panNumber,
    dob,
    pincode,
    consentIp,
  });
  const headers = indiconnectClient.buildExperianSpHeaders(cfg.providerCode);
  headers.myAppId = appId;
  let response;
  try {
    response = await axios.post(
      url,
      { query, variables: {} },
      { headers, timeout: 60000 },
    );
  } catch (apiError) {
    if (apiError.code === "ETIMEDOUT" || apiError.code === "ECONNABORTED") {
      fail(
        504,
        "Request timeout when connecting to Experian. Please try again later.",
        { error: "TIMEOUT_ERROR" },
      );
    }
    if (apiError.isAxiosError && !apiError.response) {
      fail(502, "Network error when connecting to Experian.", {
        error: "NETWORK_ERROR",
      });
    }
    if (apiError.response?.status === 429) {
      fail(429, "Too many requests to Experian. Please try again later.", {
        error: "RATE_LIMIT_EXCEEDED",
      });
    }
    const ed = apiError?.response?.data;
    if (
      ed?.message_code === "balance_exhausted" ||
      ed?.message === "API Balance Exhausted. Please recharge."
    ) {
      fail(503, "Credit check is temporarily unavailable due to a provider issue. Please try again later or contact CreditDost support.");
    }
    if (apiError.response) {
      fail(
        apiError.response.status,
        apiError.response.data?.message || "Experian check failed",
        { error: apiError.response.data },
      );
    }
    fail(500, apiError.message || "Experian check failed");
  }
  const parsed = indiconnectClient.parseExperianSpResponse(response.data);
  const failReason = indiconnectClient.indiconnectFailed(parsed, "experian");
  if (failReason) {
    fail(502, failReason, {
      error: parsed.error || null,
      txnId: parsed.txn_id || null,
    });
  }
  console.log(
    `IndiConnect Experian-SP: score=${parsed.score ?? "null"} conf=${parsed.scoreConfidence ?? "-"} match=${parsed.exactMatch ?? "-"} report=${parsed.creditProfileHeader?.ReportNumber ?? "-"} txn=${parsed.txn_id}`,
  );
  return { parsed, response };
};

// Get Surepass API key (admin only)
const getSurepassApiKey = async (req, res) => {
  try {
    const setting = await Setting.findOne({ key: "surepass_api_key" });

    if (!setting) {
      return res
        .status(404)
        .json({ message: "Surepass API key not configured" });
    }

    // Return only a masked version of the API key for security
    const maskedKey =
      setting.value.substring(0, 4) +
      "..." +
      setting.value.substring(setting.value.length - 4);

    res.json({
      message: "Surepass API key retrieved successfully",
      apiKey: maskedKey,
      hasApiKey: true,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Map bureau names to Surepass API endpoints and request data format
const getBureauConfig = (bureau) => {
  const configs = {
    cibil: {
      endpoint:
        "https://kyc-api.surepass.io/api/v1/credit-report-cibil/fetch-report-pdf",
      formatData: (data) => ({
        mobile: data.mobile,
        pan: data.pan,
        name: data.name,
        gender: data.gender ? data.gender.toLowerCase() : "male",
        consent: "Y",
      }),
    },
    crif: {
      endpoint:
        "https://kyc-api.surepass.app/api/v1/credit-report-crif/fetch-report-pdf",
      formatData: (data) => {
        // Split name into first and last name
        const nameParts = data.name.split(" ");
        const firstName = nameParts[0] || "";
        const lastName = nameParts.slice(1).join(" ") || " ";

        return {
          first_name: firstName,
          last_name: lastName,
          mobile: data.mobile,
          pan: data.pan,
          consent: "Y",
          raw: false,
        };
      },
    },
    experian: {
      endpoint:
        "https://kyc-api.surepass.io/api/v1/credit-report-experian/fetch-report-pdf",
      formatData: (data) => ({
        name: data.name,
        consent: "Y",
        mobile: data.mobile,
        pan: data.pan,
      }),
    },
    equifax: {
      endpoint:
        "https://kyc-api.surepass.io/api/v1/credit-report-v2/fetch-pdf-report",
      formatData: (data) => {
        // If id_number and id_type are provided directly (from frontend), use them
        // Otherwise, fall back to the traditional method of using pan or aadhaar
        if (data.id_number && data.id_type) {
          return {
            name: data.name,
            id_number: data.id_number,
            id_type: data.id_type,
            mobile: data.mobile,
            consent: "Y",
          };
        } else {
          // Fallback to traditional method
          return {
            name: data.name,
            id_number: data.pan || data.aadhaar,
            id_type: data.pan ? "pan" : "aadhaar",
            mobile: data.mobile,
            consent: "Y",
          };
        }
      },
    },
  };
  return configs[bureau] || configs.cibil;
};

// Bureau rejected the PAN/name/mobile combination: block that PAN for
// franchise checks for PAN_BLOCK_HOURS
const PAN_BLOCK_HOURS = 48;
const INVALID_INPUTS_MESSAGE = /invalid id number or combination of inputs/i;

const savePanBlock = async (pan, reason) => {
  if (!pan) return;

  try {
    await PanBlock.updateOne(
      { pan: String(pan).toUpperCase() },
      {
        $set: {
          reason,
          blockedUntil: new Date(Date.now() + PAN_BLOCK_HOURS * 60 * 60 * 1000),
        },
      },
      { upsert: true },
    );
  } catch (blockError) {
    console.error("PAN block save failed:", blockError.message);
  }
};

const blockPanOnInvalidInputs = async (pan, message) => {
  if (!INVALID_INPUTS_MESSAGE.test(String(message || ""))) return;
  await savePanBlock(pan, message);
};

// CIBIL / Equifax "no record" / "no data" outcome: lock the PAN for 48h
const NO_RECORD_MESSAGE = /no\s*(bureau|cibil|equifax)?\s*record\s*found|no\s*data\s*found/i;

const blockPanOnNoRecord = async (pan, message) => {
  if (!NO_RECORD_MESSAGE.test(String(message || ""))) return;
  await savePanBlock(pan, message);
};

// Partner CIBIL request that failed to produce a report (bureau rejection,
// provider error, or PDF generation failure): lock the PAN for 48h.
// Platform-side errors (config, timeouts, network, rate limits, exhausted
// balance) must not call this.
const blockPanOnCibilFailure = async (pan, message) => {
  await savePanBlock(pan, message || "CIBIL report failed");
};

// Fallback: download the provider's PDF and validate it. Returns "/reports/<file>" or null.
const downloadProviderPdf = async (reportUrl, reportId) => {
  if (!reportUrl) return null;
  let localFilePath;
  try {
    const reportsDir = path.join(__dirname, "../reports");
    if (!fs.existsSync(reportsDir)) {
      fs.mkdirSync(reportsDir, { recursive: true });
    }

    const filename = `credit_report_${reportId}_${Date.now()}.pdf`;
    localFilePath = path.join(reportsDir, filename);

    const pdfResponse = await axios({
      method: "GET",
      url: reportUrl,
      responseType: "stream",
      timeout: 30000,
    });

    const writer = fs.createWriteStream(localFilePath);
    await new Promise((resolve, reject) => {
      pdfResponse.data.on("error", reject);
      writer.on("error", reject);
      writer.on("finish", resolve);
      pdfResponse.data.pipe(writer);
    });

    if (!isValidPdf(localFilePath)) {
      throw new Error("Downloaded report is not a valid PDF");
    }
    return `/reports/${filename}`;
  } catch (err) {
    console.error("PROVIDER PDF DOWNLOAD ERROR:", err.message);
    if (localFilePath && fs.existsSync(localFilePath)) {
      try {
        fs.unlinkSync(localFilePath);
      } catch (cleanupErr) {
        console.error("PROVIDER PDF CLEANUP ERROR:", cleanupErr.message);
      }
    }
    return null;
  }
};

const checkCreditScore = async (req, res) => {
  try {
    let franchise = null;
    let response = null;

    // 1. Validate request
    const { error } = creditCheckSchema.validate(req.body, {
      abortEarly: false,
    });

    if (error) {
      return res.status(400).json({
        message: "Validation error",
        details: error.details.map((detail) => detail.message),
      });
    }

    const {
      name,
      mobile,
      personId,
      bureau = "cibil",
      pan,
      aadhaar,
      dob,
      gender,
      pincode,
      id_number,
      id_type,
    } = req.body;

    const normalizedBureau = String(bureau).toLowerCase().trim();
    const isAdmin = req.user.role === "admin";

    const isCibilRequest = ["cibil", "cibil-surepass", "cibil-ongrid"].includes(
      normalizedBureau,
    );

    // 2. Franchise checks
    if (!isAdmin) {
      // PAN temporarily blocked after the bureau rejected its inputs
      const panBlock = pan
        ? await PanBlock.findOne({
          pan: String(pan).toUpperCase(),
          blockedUntil: { $gt: new Date() },
        })
        : null;

      // Blocked PANs look like a normal no-record result to the partner
      if (panBlock) {
        return res.status(400).json({
          message: "No Data Found",
        });
      }

      // Mobile + PAN locked after the prefill details did not match
      const prefillLock =
        mobile && pan ? await findActivePrefillLock(mobile, pan) : null;
      if (prefillLock) {
        return res.status(400).json({
          message: lockedMessage(prefillLock.blockedUntil),
        });
      }

      if (isCibilRequest) {
        const lastReport = await CreditReport.findOne({
          mobile,
          pan,
          bureau: normalizedBureau === "cibil" ? "cibil" : normalizedBureau,
        }).sort({ createdAt: -1 });

        // 15-day CIBIL restriction: block re-download within 15 days
        if (lastReport?.createdAt) {
          const diffDays =
            (Date.now() - new Date(lastReport.createdAt).getTime()) /
            (1000 * 60 * 60 * 24);

          if (diffDays >= 0 && diffDays < 15) {
            const remainingDays = Math.ceil(15 - diffDays);

            return res.status(400).json({
              message: `This report has already been downloaded. Try again after ${remainingDays} days.`,
            });
          }
        }
      }

      franchise = await Franchise.findById(req.user.franchiseId);

      if (!franchise) {
        return res.status(404).json({
          message: "Franchise not found",
        });
      }

      if (franchise.creditHold) {
        return res.status(403).json({
          code: "CREDIT_HOLD",
          message: "Your credits are on hold. Please contact admin.",
        });
      }

      if (Number(franchise.credits) < 1) {
        return res.status(400).json({
          message: "Insufficient credits to generate credit report",
        });
      }
    }

    // 3. Fetch report from selected bureau
    try {
      // Partner CIBIL now runs on Surepass (see the Surepass branch below).
      // Finpass CIBIL is kept here for reference and is disabled:
      /*
      if (normalizedBureau === "cibil") {
        // CIBIL via Finpass (replaces Digi for partner CIBIL)
        if (!pan) {
          return res.status(400).json({
            message: "PAN is required for CIBIL",
          });
        }

        const normalizedGender = String(gender || "").trim().toLowerCase();
        if (!["male", "female"].includes(normalizedGender)) {
          return res.status(400).json({
            message: "Gender (male or female) is required for CIBIL",
          });
        }

        let finpassBody;
        try {
          finpassBody = await finpassClient.fetchCibilReport({
            pan: String(pan).toUpperCase(),
            name,
            mobile,
            gender: normalizedGender,
          });
        } catch (finpassErr) {
          if (finpassErr.code === "FINPASS_NOT_CONFIGURED") {
            return res.status(500).json({
              message:
                "Finpass credentials not configured (FINPASS_API_KEY / FINPASS_API_SECRET)",
            });
          }

          const fmsg =
            finpassErr.response?.data?.message ||
            finpassErr.message ||
            "Finpass CIBIL request failed";

          console.error(
            "FINPASS ERROR status:",
            finpassErr.response?.status ?? finpassErr.code ?? "none",
          );

          await blockPanOnInvalidInputs(pan, fmsg);
          await blockPanOnNoRecord(pan, fmsg);
          if (!isAdmin && finpassErr.response && finpassErr.response.status !== 429) {
            await blockPanOnCibilFailure(pan, fmsg);
          }

          return res.status(502).json({
            message: fmsg,
            error: finpassErr.response?.data || null,
          });
        }

        response = { data: finpassBody };
        response.__finpass = finpassClient.parseCibilResponse(finpassBody);

        const hasResult =
          response.__finpass.score != null &&
          Object.keys(response.__finpass.cibilData || {}).length > 0;

        if (!hasResult) {
          // No bureau record: block the PAN and charge nothing
          const nmsg = "No CIBIL record found";
          await savePanBlock(pan, nmsg);
          await blockPanOnInvalidInputs(pan, nmsg);

          return res.status(502).json({
            message: nmsg,
            error: null,
          });
        }
      } else */
      if (isIndiconnectCibilBureau(normalizedBureau)) {
        // CIBIL via IndiConnect (cibil-surepass / cibil-ongrid)
        const cfg = await getIndiconnectCibilConfig();

        if (!cfg?.serviceKey || !cfg?.auth || !cfg?.providerCode) {
          return res.status(500).json({
            message:
              "IndiConnect CIBIL credentials not configured (service-key / auth / provider code)",
          });
        }

        const endpoint = cfg.endpoint.startsWith("/")
          ? cfg.endpoint
          : `/${cfg.endpoint}`;

        const url = `${cfg.baseUrl}${endpoint}`;

        const payload = indiconnectClient.buildCibilPayload({
          pan,
          name,
          mobile,
        });

        response = await axios.post(url, payload, {
          headers: {
            "Content-Type": "application/json",
            "service-key": cfg.serviceKey,
            Authorization: cfg.auth,
            providercode: cfg.providerCode,
          },
          timeout: 60000,
        });

        response.__indiconnect = indiconnectClient.parseCibilResponse(
          response.data,
        );

        response.__indiconnectBureau = "cibil";

        const failReason = indiconnectClient.indiconnectFailed(
          response.__indiconnect,
        );

        if (failReason) {
          await blockPanOnInvalidInputs(pan, failReason);
          await blockPanOnNoRecord(pan, failReason);
          if (!isAdmin) {
            await blockPanOnCibilFailure(pan, failReason);
          }

          return res.status(502).json({
            message: failReason,
            error: response.__indiconnect.error || null,
            txnId: response.__indiconnect.txn_id || null,
          });
        }
      } else if (normalizedBureau === "crif") {
        // CRIF via IndiConnect
        const cfg = await getIndiconnectConfig("crif");

        if (!cfg?.serviceKey || !cfg?.auth || !cfg?.providerCode) {
          return res.status(500).json({
            message:
              "IndiConnect CRIF credentials not configured (service-key / auth / provider code)",
          });
        }

        const endpoint = cfg.endpoint.startsWith("/")
          ? cfg.endpoint
          : `/${cfg.endpoint}`;

        const url = `${cfg.baseUrl}${endpoint}`;

        const payload = indiconnectClient.buildCrifPayload({
          pan,
          name,
          mobile,
        });

        response = await axios.post(url, payload, {
          headers: {
            "Content-Type": "application/json",
            "service-key": cfg.serviceKey,
            Authorization: cfg.auth,
            providercode: cfg.providerCode,
          },
          timeout: 60000,
        });

        response.__indiconnect = indiconnectClient.parseCrifResponse(
          response.data,
        );

        response.__indiconnectBureau = "crif";

        const failReason = indiconnectClient.indiconnectFailed(
          response.__indiconnect,
        );

        if (failReason) {
          await blockPanOnInvalidInputs(pan, failReason);

          return res.status(502).json({
            message: failReason,
            error: response.__indiconnect.error || null,
            txnId: response.__indiconnect.txn_id || null,
          });
        }

        console.log("IndiConnect CRIF:", {
          score: response.__indiconnect.score ?? null,
          hasReportUrl: Boolean(response.__indiconnect.reportUrl),
          bureauStatus: response.__indiconnect.bureauStatus,
          bureauMessage: response.__indiconnect.bureauMessage,
          txnId: response.__indiconnect.txn_id,
        });
      } else if (normalizedBureau === "experian") {
        // Experian Soft-Pull via IndiConnect
        const missing = [];

        if (!pincode) missing.push("pincode");
        if (!dob) missing.push("dob");

        if (missing.length) {
          return res.status(400).json({
            message: "Missing required fields for Experian",
            missingFields: missing,
          });
        }

        const split = indiconnectClient.splitFullName(name);

        if (!split) {
          return res.status(400).json({
            message: "Full name must contain first and last name for Experian",
          });
        }

        const normalizedDob =
          dob instanceof Date
            ? dob.toISOString().slice(0, 10)
            : String(dob).slice(0, 10);

        const out = await runExperianSoftPull({
          firstName: split.firstName,
          lastName: split.lastName,
          mobile,
          panNumber: pan,
          dob: normalizedDob,
          pincode,
          consentIp: req.ip,
        });

        if (!out?.response) {
          throw new Error("Experian Soft-Pull did not return a valid response");
        }

        response = out.response;
        response.__indiconnect = out.parsed;
        response.__indiconnectBureau = "experian";

        if (!response.__indiconnect) {
          throw new Error("Experian response could not be parsed");
        }
      } else {
        // Surepass: Equifax and other configured bureaus
        const surepassApiKey = await getSurepassApiKeyValue();

        if (!surepassApiKey) {
          return res.status(500).json({
            message: "Surepass API key not configured",
          });
        }

        const bureauConfig = getBureauConfig(
          normalizedBureau === "cibil-surepass" ? "cibil" : normalizedBureau,
        );

        if (
          !bureauConfig ||
          typeof bureauConfig.formatData !== "function" ||
          !bureauConfig.endpoint
        ) {
          return res.status(400).json({
            message: `Unsupported bureau: ${normalizedBureau}`,
          });
        }

        const requestData = bureauConfig.formatData({
          name,
          mobile,
          personId,
          pan,
          aadhaar,
          dob,
          gender,
          id_number: id_number || null,
          id_type: id_type || null,
        });

        const start = Date.now();

        response = await surepassClient.makeCreditCheckRequest(
          surepassApiKey,
          bureauConfig.endpoint,
          requestData,
        );

        console.log(`Credit bureau response took ${Date.now() - start} ms`);
      }

      if (!response || typeof response !== "object") {
        throw new Error("Credit bureau returned an invalid response");
      }

      // Equifax (Surepass) success envelope carrying a no-record / no-data message
      if (["equifax", "cibil"].includes(normalizedBureau)) {
        await blockPanOnNoRecord(
          pan,
          response.data?.message || response.data?.data?.message,
        );
      }
    } catch (apiError) {
      console.error("CREDIT BUREAU API ERROR:", {
        bureau: normalizedBureau,
        message: apiError.message,
        status: apiError.response?.status,
        data: apiError.response?.data,
      });

      if (apiError.statusCode && normalizedBureau === "experian") {
        return res.status(apiError.statusCode).json(
          apiError.body || {
            message: apiError.message || "Experian request failed",
          },
        );
      }

      const errorData = apiError?.response?.data;

      // Equifax (Surepass) error envelope carrying "No Data Found" / "No Record Found"
      if (["equifax", "cibil"].includes(normalizedBureau)) {
        await blockPanOnNoRecord(
          pan,
          errorData?.message || apiError.message,
        );
      }

      if (
        errorData?.message_code === "balance_exhausted" ||
        errorData?.message === "API Balance Exhausted. Please recharge."
      ) {
        return res.status(503).json({
          success: false,
          message:
            "Credit check is temporarily unavailable due to a provider issue. Please try again later or contact CreditDost support.",
        });
      }

      if (apiError.code === "ETIMEDOUT" || apiError.code === "ECONNABORTED") {
        return res.status(504).json({
          message:
            "Request timeout when connecting to credit bureau. Please try again later.",
          error: "TIMEOUT_ERROR",
        });
      }

      if (apiError.isAxiosError && !apiError.response) {
        return res.status(502).json({
          message:
            "Network error when connecting to credit bureau. Please try again later.",
          error: "NETWORK_ERROR",
        });
      }

      if (apiError.response?.status === 429) {
        return res.status(429).json({
          message:
            "Too many requests to credit bureau. Please try again later.",
          error: "RATE_LIMIT_EXCEEDED",
        });
      }

      // Bureau answered with a failure for a partner CIBIL request: lock the PAN
      if (apiError.response && isCibilRequest && !isAdmin) {
        await blockPanOnCibilFailure(
          pan,
          errorData?.message || apiError.message,
        );
      }

      if (apiError.response) {
        return res
          .status(
            apiError.response.status >= 400 && apiError.response.status < 600
              ? apiError.response.status
              : 502,
          )
          .json({
            message: errorData?.message || "Credit check failed",
            error: errorData || apiError.message,
          });
      }

      return res.status(500).json({
        message: "Credit bureau API failed",
        error: apiError.message,
      });
    }

    // 4. Parse score and report URL
    let score = null;
    let reportUrl = null;

    const indiconnectBureau = response.__indiconnectBureau || null;

    if (isIndiconnectCibilBureau(normalizedBureau)) {
      const parsed =
        response.__indiconnect ||
        indiconnectClient.parseCibilResponse(response.data);

      response.__indiconnect = parsed;

      score = parsed?.score ?? null;
      reportUrl = parsed?.pdfUrl || parsed?.htmlUrl || null;
    } else if (
      indiconnectBureau === "crif" ||
      indiconnectBureau === "experian"
    ) {
      const parsed = response.__indiconnect;

      score = parsed?.score ?? null;

      // Experian PDF is generated locally.
      reportUrl =
        indiconnectBureau === "experian" ? null : parsed?.reportUrl || null;
    } else {
      const data = response?.data?.data;

      score = data?.score ?? data?.credit_score ?? null;

      reportUrl =
        data?.report_url ||
        data?.pdf_url ||
        data?.credit_report_link ||
        data?.report_link ||
        null;
    }

    const isIndiconnectBureau = Boolean(indiconnectBureau);
    const isIndiconnectCibil = isIndiconnectCibilBureau(normalizedBureau);

    // 5. Save report record
    const reportTableData = {
      userId: req.user.id,
      franchiseId: isAdmin ? null : req.user.franchiseId,
      name,
      mobile,
      pan,
      aadhaar,
      dob,
      gender,
      score,
      bureau: ["cibil-ongrid", "cibil-surepass"].includes(normalizedBureau)
        ? "cibil"
        : normalizedBureau,
      reportData: response.data ?? response.__indiconnect ?? {},
      reportUrl,
      ...(isIndiconnectBureau && reportUrl ? { pdfStatus: "pending" } : {}),
      ...(indiconnectBureau === "experian" ? { pdfStatus: "pending" } : {}),
    };

    const creditReport = new CreditReport(reportTableData);

    await creditReport.save();

    // 6. Deduct franchise credits
    let remainingCredits = null;

    if (!isAdmin && franchise) {
      const charged = await Franchise.findOneAndUpdate(
        {
          _id: franchise._id,
          credits: { $gte: 1 },
          creditHold: { $ne: true },
        },
        {
          $inc: { credits: -1 },
        },
        {
          new: true,
        },
      );

      if (!charged) {
        return res.status(400).json({
          message: "Insufficient credits to generate credit report",
        });
      }

      remainingCredits = charged.credits;
    }

    // 7. Sync Google Sheets without blocking the response
    googleSheetsService
      .initialize()
      .then(() => googleSheetsService.syncCreditScoreData())
      .catch((syncError) => {
        console.error(
          "Failed to sync credit score data with Google Sheets:",
          syncError.message,
        );
      });

    // 8. Generate CIBIL PDF synchronously
    // Do NOT run the old setImmediate/background renderer as well.
    // Finpass CIBIL is disabled; partner CIBIL comes from Surepass with its report link
    const isFinpassCibil = false;

    if ((isIndiconnectCibil || isFinpassCibil) && !creditReport.localPath) {
      try {
        const reportId = String(creditReport._id);
        const rawCibilData = isFinpassCibil
          ? response.__finpass?.cibilData
          : response.__indiconnect?.cibilData;

        if (!rawCibilData || typeof rawCibilData !== "object") {
          throw new Error("CIBIL data is missing from the bureau response");
        }

        console.log("[CIBIL PDF] Starting generation:", {
          creditReportId: reportId,
          source: isFinpassCibil ? "finpass" : "indiconnect",
          cibilDataKeys: Object.keys(rawCibilData),
        });

        const generated = isFinpassCibil
          ? await finpassCibilPdf.generateFinpassCibilPdf(
              rawCibilData,
              score,
              reportId,
            )
          : await generateCibilPdf(
              {
                data: {
                  cibilData: rawCibilData,
                  verify:
                    response.data?.verify || response.data?.data?.verify || {},
                },
              },
              reportId,
            );

        if (!generated?.success) {
          throw new Error("CIBIL PDF service returned success=false");
        }

        if (!generated.filePath) {
          throw new Error("CIBIL PDF service did not return filePath");
        }

        if (!fs.existsSync(generated.filePath)) {
          throw new Error(
            `Generated PDF file does not exist: ${generated.filePath}`,
          );
        }

        const stats = fs.statSync(generated.filePath);

        if (!stats.isFile() || stats.size === 0) {
          throw new Error("Generated CIBIL PDF is empty or is not a file");
        }

        const fd = fs.openSync(generated.filePath, "r");
        const headerBuffer = Buffer.alloc(5);

        try {
          fs.readSync(fd, headerBuffer, 0, 5, 0);
        } finally {
          fs.closeSync(fd);
        }

        const header = headerBuffer.toString("ascii");

        if (header !== "%PDF-") {
          throw new Error(
            `Generated file is not a valid PDF. Header: ${header}`,
          );
        }

        // Store the URL/path expected by your report-serving route.
        creditReport.localPath = generated.relativePath || generated.pdfUrl;

        creditReport.pdfStatus = "ready";

        await creditReport.save();

        console.log("[CIBIL PDF] Generated successfully:", {
          creditReportId: reportId,
          fileName: generated.fileName,
          size: stats.size,
          localPath: creditReport.localPath,
        });
      } catch (pdfError) {
        console.error("[CIBIL PDF] Generation failed:", {
          creditReportId: String(creditReport._id),
          message: pdfError.message,
          stack: pdfError.stack,
        });

        // Finpass: fall back to the provider's own PDF link
        const fallbackPath = isFinpassCibil
          ? await downloadProviderPdf(reportUrl, String(creditReport._id))
          : null;

        if (fallbackPath) {
          creditReport.localPath = fallbackPath;
        }
        creditReport.pdfStatus = fallbackPath ? "ready" : "failed";

        await creditReport.save().catch((saveError) => {
          console.error(
            "[CIBIL PDF] Failed to update status:",
            saveError.message,
          );
        });
      }
    }

    // 9. Generate Experian PDF locally
    if (
      indiconnectBureau === "experian" &&
      response?.data &&
      !creditReport.localPath
    ) {
      try {
        const reportId = String(creditReport._id);

        const rawExperianResult =
          response.data?.data?.verify?.result ||
          response.data?.verify?.result ||
          response.data?.data?.data?.verify?.result ||
          response.data;

        if (
          !rawExperianResult ||
          typeof rawExperianResult !== "object" ||
          !rawExperianResult.SCORE
        ) {
          throw new Error(
            "Raw Experian result not found. Check response.data structure.",
          );
        }

        const pdfBuffer = await generateExperianPdf(rawExperianResult);

        if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
          throw new Error(
            "generateExperianPdf must return a non-empty PDF Buffer",
          );
        }

        const reportsDir = path.resolve(__dirname, "../reports");

        fs.mkdirSync(reportsDir, { recursive: true });

        const filename = `credit_report_${reportId}_${Date.now()}.pdf`;

        const absolutePath = path.join(reportsDir, filename);

        fs.writeFileSync(absolutePath, pdfBuffer);

        const stats = fs.statSync(absolutePath);
        const header = pdfBuffer.subarray(0, 5).toString("ascii");

        if (stats.size === 0 || header !== "%PDF-") {
          throw new Error(
            `Invalid PDF file. Size=${stats.size}, header=${header}`,
          );
        }

        creditReport.localPath = `/reports/${filename}`;
        creditReport.pdfStatus = "ready";

        await creditReport.save();

        console.log("[EXPERIAN PDF] Generated successfully:", {
          creditReportId: reportId,
          filename,
          size: stats.size,
        });
      } catch (genErr) {
        console.error("[EXPERIAN PDF] Generation failed:", {
          creditReportId: String(creditReport._id),
          message: genErr.message,
          stack: genErr.stack,
        });

        creditReport.pdfStatus = "failed";

        await creditReport.save().catch((saveError) => {
          console.error(
            "[EXPERIAN PDF] Failed to update status:",
            saveError.message,
          );
        });
      }
    }

    // 10. Download direct PDF URLs.
    // Do not treat CIBIL web-token pages as direct PDF files.
    const isCibilWebReportUrl =
      isIndiconnectCibil &&
      typeof reportUrl === "string" &&
      /myscore\.cibil\.com\/CreditView\/webtokenasset\.page/i.test(reportUrl);

    if (
      reportUrl &&
      !creditReport.localPath &&
      !isCibilWebReportUrl &&
      (!isIndiconnectBureau || !indiconnectClient.isHtmlReportUrl(reportUrl))
    ) {
      let localFilePath = null;

      try {
        const reportsDir = path.join(__dirname, "../reports");

        fs.mkdirSync(reportsDir, { recursive: true });

        const filename = `credit_report_${creditReport._id}_${Date.now()}.pdf`;

        localFilePath = path.join(reportsDir, filename);

        const pdfResponse = await axios({
          method: "GET",
          url: reportUrl,
          responseType: "arraybuffer",
          timeout: 180000,
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          },
        });

        const pdfBuffer = Buffer.from(pdfResponse.data);

        if (
          pdfBuffer.length < 5 ||
          pdfBuffer.subarray(0, 5).toString("ascii") !== "%PDF-"
        ) {
          throw new Error("Report URL did not return a valid PDF file");
        }

        fs.writeFileSync(localFilePath, pdfBuffer);

        creditReport.localPath = `/reports/${filename}`;
        creditReport.pdfStatus = "ready";

        await creditReport.save();

        console.log("[PDF DOWNLOAD] Saved successfully:", {
          creditReportId: String(creditReport._id),
          filename,
          size: pdfBuffer.length,
        });
      } catch (downloadError) {
        console.error("[PDF DOWNLOAD] Failed:", {
          creditReportId: String(creditReport._id),
          message: downloadError.message,
        });

        if (localFilePath && fs.existsSync(localFilePath)) {
          fs.unlinkSync(localFilePath);
        }

        if (isIndiconnectBureau) {
          creditReport.pdfStatus = "failed";

          await creditReport.save().catch(() => { });
        }
      }
    } else if (isCibilWebReportUrl && !creditReport.localPath) {
      console.log(
        "[CIBIL PDF] Skipping web-token URL; it is not a direct PDF download URL.",
      );
    }

    // 11. CRIF styled PDF fallback

    if (indiconnectBureau === "crif" && !creditReport.localPath) {
      try {
        const parsed = response.__indiconnect;

        const rawCrif = parsed?.bureauData?.credit_report;

        if (!rawCrif || typeof rawCrif !== "object") {
          throw new Error(
            "CRIF credit_report data missing from bureau response",
          );
        }

        if (typeof crifStyledPdf?.generateCrifPdf !== "function") {
          throw new Error(
            "crifStyledPdf.generateCrifPdf is not a function. Check the import/export.",
          );
        }

        // This template returns a file path, not { buffer }.
        const generatedPath = await crifStyledPdf.generateCrifPdf(
          rawCrif,
          String(creditReport._id),
        );

        if (
          typeof generatedPath !== "string" ||
          !fs.existsSync(generatedPath)
        ) {
          throw new Error(
            `CRIF PDF generator did not return an existing file path: ${generatedPath}`,
          );
        }

        const stats = fs.statSync(generatedPath);

        if (!stats.isFile() || stats.size === 0) {
          throw new Error("Generated CRIF PDF is empty or is not a file");
        }

        const fd = fs.openSync(generatedPath, "r");
        const headerBuffer = Buffer.alloc(5);

        try {
          fs.readSync(fd, headerBuffer, 0, 5, 0);
        } finally {
          fs.closeSync(fd);
        }

        if (headerBuffer.toString("ascii") !== "%PDF-") {
          throw new Error("CRIF generator output is not a valid PDF");
        }

        // Store the relative URL expected by the report-serving route.
        const reportsRoot = path.resolve(process.cwd(), "uploads");
        const relativeToUploads = path.relative(reportsRoot, generatedPath);

        if (
          relativeToUploads.startsWith("..") ||
          path.isAbsolute(relativeToUploads)
        ) {
          throw new Error(
            "Generated CRIF PDF is outside the uploads directory",
          );
        }

        creditReport.localPath = `/uploads/${relativeToUploads.split(path.sep).join("/")}`;

        creditReport.pdfStatus = "ready";
        await creditReport.save();

        console.log("[CRIF PDF] Generated successfully:", {
          creditReportId: String(creditReport._id),
          filePath: generatedPath,
          localPath: creditReport.localPath,
          size: stats.size,
        });
      } catch (crifPdfErr) {
        console.error("[CRIF PDF] Generation failed:", {
          creditReportId: String(creditReport._id),
          message: crifPdfErr.message,
          stack: crifPdfErr.stack,
        });

        creditReport.pdfStatus = "failed";
        await creditReport.save().catch(() => { });
      }
    }

    // 12. Final API response
    const noCibilRecord =
      isIndiconnectCibil &&
      (response.__indiconnect?.bureauStatus === 2 ||
        /no\s*record\s*found/i.test(
          response.__indiconnect?.bureauMessage || "",
        ));

    // CIBIL no-record (IndiConnect bureauStatus 2): lock the PAN for 48h
    if (noCibilRecord) {
      await savePanBlock(
        pan,
        response.__indiconnect?.bureauMessage || "No CIBIL record found",
      );
    }

    // Partner CIBIL report fetched but PDF failed to generate: lock the PAN for 48h
    if (!isAdmin && isCibilRequest && creditReport.pdfStatus === "failed") {
      await blockPanOnCibilFailure(pan, "CIBIL report PDF generation failed");
    }

    const responsePayload = {
      message: noCibilRecord
        ? "No CIBIL record found for these details"
        : `Credit report retrieved successfully from ${normalizedBureau.toUpperCase()}`,
      provider: isIndiconnectBureau ? "indiconnect" : "surepass",
      creditReport: {
        id: creditReport._id,
        name: creditReport.name,
        mobile: creditReport.mobile,
        pan: creditReport.pan,
        aadhaar: creditReport.aadhaar,
        score: creditReport.score,
        bureau: creditReport.bureau,
        reportUrl: creditReport.reportUrl,
        localPath: creditReport.localPath || null,
        pdfStatus: creditReport.pdfStatus || null,
        txnId: response.__indiconnect?.txn_id || null,
        createdAt: creditReport.createdAt,
      },
      remainingCredits,
    };

    console.log(`[CREDIT REPORT] ${normalizedBureau.toUpperCase()} processed`, {
      creditReportId: String(creditReport._id),
      score: creditReport.score,
      pdfStatus: creditReport.pdfStatus || null,
    });

    return res.status(200).json(responsePayload);
  } catch (error) {
    console.error("Credit check controller error:", {
      message: error.message,
      stack: error.stack,
    });

    if (res.headersSent) {
      return;
    }

    return res.status(500).json({
      message: "Server error",
      error: error.message,
      ...(process.env.NODE_ENV === "development" && {
        stack: error.stack,
      }),
    });
  }
};

// Check credit score for specific bureau (public version for Experian only)
const checkCreditScorePublic = async (req, res) => {
  try {
    console.log("=== Starting checkCreditScorePublic ===");
    console.log("Request body received:", JSON.stringify(req.body, null, 2));

    // Validate request body
    const { error } = creditCheckSchema.validate(req.body, {
      abortEarly: false,
    });
    if (error) {
      console.log("Validation failed:", error.details);
      const errorMessages = error.details.map((detail) => detail.message);
      return res.status(400).json({
        message: "Validation error",
        details: errorMessages,
      });
    }

    const {
      name,
      mobile,
      email, // Add email
      personId,
      bureau = "experian",
      pan,
      aadhaar,
      dob,
      gender,
      occupation,
      city,
      state,
      language,
    } = req.body;

    console.log("Parsed form data:", { name, mobile, email, bureau, pan });

    // Only allow Experian for public access
    if (bureau !== "experian") {
      console.log(
        "Bureau validation failed - only Experian allowed for public access",
      );
      return res.status(400).json({
        message: "Only Experian credit reports are available for public access",
      });
    }

    // Experian Soft-Pull requires pincode + dob on top of the base fields
    const { pincode: pubPincode } = req.body;
    {
      const missing = [];
      if (!pubPincode) missing.push("pincode");
      if (!dob) missing.push("dob");
      if (missing.length) {
        return res.status(400).json({
          message: "Missing required fields for Experian",
          missingFields: missing,
        });
      }
    }
    const pubSplit = indiconnectClient.splitFullName(name);
    if (!pubSplit) {
      return res.status(400).json({
        message: "Full name must contain first and last name for Experian",
      });
    }

    // Make request to IndiConnect Soft-Pull API
    let response;
    try {
      const out = await runExperianSoftPull({
        firstName: pubSplit.firstName,
        lastName: pubSplit.lastName,
        mobile,
        panNumber: pan,
        dob:
          dob instanceof Date
            ? dob.toISOString().slice(0, 10)
            : String(dob).slice(0, 10),
        pincode: pubPincode,
        consentIp: req.ip,
      });
      response = out.response;
      response.__indiconnect = out.parsed;
      response.__indiconnectBureau = "experian";

      console.log("IndiConnect API response received:", {
        status: response.status,
        statusText: response.statusText,
        hasData: !!response.data,
        score: response.__indiconnect.score,
        txn: response.__indiconnect.txn_id,
      });
    } catch (apiError) {
      // Structured errors from the Soft-Pull runner (config/validation/
      // provider failures) already carry HTTP semantics
      if (apiError.statusCode && apiError.body) {
        return res.status(apiError.statusCode).json(apiError.body);
      }
      console.error("IndiConnect API error occurred:");
      console.error("- Message:", apiError.message);
      console.error("- Code:", apiError.code);
      console.error("- Is Axios Error:", apiError.isAxiosError);
      console.error("- Response Status:", apiError.response?.status);
      console.error(
        "- Response Data:",
        JSON.stringify(apiError.response?.data, null, 2),
      );
      const errorData = apiError?.response?.data;

      // Hide Surepass Balance Exhausted message
      if (
        errorData?.message_code === "balance_exhausted" ||
        errorData?.message === "API Balance Exhausted. Please recharge."
      ) {
        return res.status(503).json({
          success: false,
          message:
            "Credit check is temporarily unavailable due to a provider issue. Please try again later or contact CreditDost support.",
        });
      }

      // Handle timeout specifically
      if (apiError.code === "ETIMEDOUT" || apiError.code === "ECONNABORTED") {
        return res.status(504).json({
          message:
            "Request timeout when connecting to credit bureau. Please try again later.",
          error: "TIMEOUT_ERROR",
        });
      }

      // Handle network errors
      if (apiError.isAxiosError && !apiError.response) {
        return res.status(502).json({
          message:
            "Network error when connecting to credit bureau. Please check your internet connection and try again.",
          error: "NETWORK_ERROR",
        });
      }

      // Handle rate limiting specifically (HTTP 429)
      if (apiError.response?.status === 429) {
        console.error(
          "IndiConnect API rate limit exceeded:",
          apiError.response.data,
        );
        return res.status(429).json({
          message:
            "Too many requests to credit bureau. Please try again later.",
          error: "RATE_LIMIT_EXCEEDED",
        });
      }

      // Forward the error from IndiConnect API if available
      if (apiError.response) {
        return res.status(apiError.response.status).json({
          message: "Credit check failed",
          error: apiError.response.data || apiError.message,
        });
      }

      // Generic error
      return res.status(500).json({
        message: "An error occurred while checking credit score",
        error: apiError.message,
      });
    }

    // Extract score + report URL from the IndiConnect Experian result
    const parsedPublic = response.__indiconnect;
    let score = parsedPublic ? parsedPublic.score : null;
    console.log("Score extracted from IndiConnect result:", score);

    // Extract report URL from response
    let reportUrl = parsedPublic ? parsedPublic.reportUrl : null;
    console.log("Report URL extracted:", reportUrl);

    // Save credit report without user/franchise association for public reports
    console.log("Creating credit report record in database...");
    const creditReport = new CreditReport({
      name,
      mobile,
      email, // Add email
      pan,
      aadhaar,
      dob,
      gender,
      score,
      bureau,
      reportData: response.data,
      reportUrl: reportUrl,
      isPublic: true, // Mark as public report
      occupation,
      city,
      state,
      language,
    });

    await creditReport.save();
    console.log("Credit report saved to database with ID:", creditReport._id);

    // Experian Soft-Pull: render our styled PDF from the bureau JSON
    // (the bureau returns Excel data, not a PDF link).

    /**
 * Generate and save Experian PDF
 
 */

    if (
      response?.__indiconnectBureau === "experian" &&
      !creditReport.localPath
    ) {
      try {
        // The template expects the raw Experian report fields.
        // Prefer the original API response, not the normalized parsed score.
        const rawExperianResponse = response?.data;

        if (!rawExperianResponse || typeof rawExperianResponse !== "object") {
          throw new Error(
            "Raw Experian response is missing. Check response.data.",
          );
        }

        // Log only field names; do not log sensitive credit-report data.
        console.log("[EXPERIAN PDF] Response keys:", {
          responseKeys: Object.keys(response || {}),
          rawKeys: Object.keys(rawExperianResponse || {}),
          parsedKeys: Object.keys(response.__indiconnect || {}),
        });

        const pdfBuffer = await generateExperianPdf(
          rawExperianResponse,
          String(creditReport._id),
        );

        if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
          throw new Error("PDF generator did not return a non-empty Buffer.");
        }

        if (pdfBuffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
          throw new Error("Generated output is not a valid PDF.");
        }

        const reportsDir = path.resolve(__dirname, "../reports");
        fs.mkdirSync(reportsDir, { recursive: true });

        const filename = `experian_${creditReport._id}.pdf`;
        const absolutePath = path.join(reportsDir, filename);

        fs.writeFileSync(absolutePath, pdfBuffer);

        // Verify the file exists and has content.
        const stats = fs.statSync(absolutePath);

        if (!stats.isFile() || stats.size === 0) {
          throw new Error("Generated PDF file is missing or empty.");
        }

        creditReport.localPath = `/reports/${filename}`;
        creditReport.pdfStatus = "ready";

        await creditReport.save();

        console.log("[EXPERIAN PDF] Saved successfully:", {
          reportId: String(creditReport._id),
          size: stats.size,
          localPath: creditReport.localPath,
        });
      } catch (genErr) {
        console.error(
          "[EXPERIAN PDF] Generation failed:",
          genErr.stack || genErr.message,
        );

        creditReport.pdfStatus = "failed";

        await creditReport.save().catch((saveErr) => {
          console.error(
            "[EXPERIAN PDF] Status update failed:",
            saveErr.message,
          );
        });
      }
    }

    // Sync with Google Sheets for public reports
    try {
      console.log("Attempting to sync with Google Sheets...");
      await googleSheetsService.initialize();
      await googleSheetsService.syncPublicCreditScoreData();
      console.log("Google Sheets sync completed");
    } catch (syncError) {
      console.error(
        "Failed to sync public credit score data with Google Sheets:",
        syncError,
      );
    }

    // If we have a report URL, download and save the PDF locally (for public reports too)
    if (reportUrl) {
      console.log("Downloading PDF report from URL:", reportUrl);
      try {
        // Create reports directory if it doesn't exist
        const reportsDir = path.join(__dirname, "../reports");
        if (!fs.existsSync(reportsDir)) {
          fs.mkdirSync(reportsDir, { recursive: true });
        }

        // Generate a unique filename
        const timestamp = Date.now();
        const filename = `credit_report_${creditReport._id}_${timestamp}.pdf`;
        const localPath = path.join(reportsDir, filename);

        // Download the PDF with timeout
        const pdfResponse = await axios({
          method: "GET",
          url: reportUrl,
          responseType: "stream",
          timeout: 30000, // 30 second timeout
        });

        // Save the PDF to local storage
        const writer = fs.createWriteStream(localPath);
        pdfResponse.data.pipe(writer);

        // Wait for the download to complete
        await new Promise((resolve, reject) => {
          writer.on("finish", resolve);
          writer.on("error", reject);
        });

        // Update the credit report with the local path
        creditReport.localPath = `/reports/${filename}`;
        await creditReport.save();
        console.log("PDF downloaded and saved locally:", localPath);
      } catch (downloadError) {
        console.error("Error downloading PDF:", downloadError);
        // We don't fail the entire request if PDF download fails
      }
    } else {
      console.log("No report URL found, skipping PDF download");
    }

    // Send the report PDF to the user on WhatsApp (non-blocking for the request)
    if (creditReport.localPath) {
      const fileName = path.basename(creditReport.localPath);
      try {
        // Preferred: text message with a "View Report" button
        const waResponse = await whatsappService.sendReportLink({
          mobile,
          name,
          score: creditReport.score,
          fileName,
        });
        console.log("WhatsApp report link sent:", waResponse);
      } catch (linkError) {
        console.error("Report link on WhatsApp failed, sending PDF instead:", linkError.response?.data || linkError.message);
        try {
          // Fallback: PDF attachment
          const backendUrl = (process.env.BACKEND_URL || "").replace(/\/$/, "");
          const waResponse = await whatsappService.sendReportDocument({
            mobile,
            fileUrl: `${backendUrl}${creditReport.localPath}`,
            name,
            score: creditReport.score,
          });
          console.log("WhatsApp report document sent:", waResponse);
        } catch (waError) {
          console.error("Error sending report on WhatsApp:", waError.response?.data || waError.message);
        }
      }
    } else {
      console.log("No local PDF available, skipping WhatsApp report delivery");
    }

    // Low-score follow-up: offer support via a "Contact Support" button
    const lowScoreThreshold = Number(process.env.LOW_SCORE_THRESHOLD || 700);
    if (creditReport.score != null && Number(creditReport.score) < lowScoreThreshold) {
      try {
        await whatsappService.sendLowScorePrompt({
          mobile,
          name,
          score: creditReport.score,
        });
        creditReport.lowScorePromptSentAt = new Date();
        await creditReport.save();
      } catch (lowScoreError) {
        console.error("Low-score WhatsApp prompt failed:", lowScoreError.response?.data || lowScoreError.message);
      }
    }

    console.log("Attempting to send emails to user and admin...");
    // Send email to user and admin
    try {
      // Send email to user
      console.log("Sending email to user:", { email, name });
      await sendCreditReportEmail(
        { email: email, name: name }, // Use the email from request
        creditReport,
      );
      console.log("User email sent successfully");

      // Send email to admin
      const adminEmail = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
      console.log("Sending email to admin:", adminEmail);
      await sendCreditReportEmail(
        { email: adminEmail, name: "Admin" },
        creditReport,
      );
      console.log("Admin email sent successfully");
    } catch (emailError) {
      console.error("Error sending email:", emailError);
      console.error("Email error stack:", emailError.stack);
      // Don't fail the request if email sending fails
    }

    console.log("=== Completed checkCreditScorePublic successfully ===");

    res.json({
      message: `Credit report retrieved successfully from ${bureau.toUpperCase()}`,
      provider: "indiconnect",
      creditReport: {
        id: creditReport._id,
        name: creditReport.name,
        mobile: creditReport.mobile,
        pan: creditReport.pan,
        aadhaar: creditReport.aadhaar,
        score: creditReport.score,
        bureau: creditReport.bureau,
        reportUrl: creditReport.reportUrl,
        localPath: creditReport.localPath,
        txnId: response.__indiconnect?.txn_id || null,
        createdAt: creditReport.createdAt,
      },
    });
  } catch (error) {
    console.error("Credit check error:", error);
    console.error("Full error stack:", error.stack);
    res.status(500).json({
      message: "Server error",
      error: error.message,
      // Don't expose sensitive error details in production
      ...(process.env.NODE_ENV === "development" && { stack: error.stack }),
    });
  }
};

// Get credit reports for franchise
const getCreditReports = async (req, res) => {
  try {
    let reports;
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const skip = (page - 1) * limit;
    if (req.user.role === "admin") {
      reports = await CreditReport.find()
        .populate("franchiseId", "name")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean();

      const total = await CreditReport.countDocuments();
      res.status(200).json({
        total,
        page,
        totalPages: Math.ceil(total / limit),
        reports,
      });
    } else {
      const filter = {
        franchiseId: req.user.franchiseId,
      };
      reports = await CreditReport.find(filter)
        .populate("franchiseId", "name")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean();

      const total = await CreditReport.countDocuments(filter);
      res.status(200).json({
        total,
        page,
        totalPages: Math.ceil(total / limit),
        reports,
      });
    }
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Get all credit reports (admin only)
// Roots a stored localPath may resolve under: backend/ (serves /reports) and repo root (serves /uploads)
const REPORT_FILE_ROOTS = [
  path.resolve(__dirname, ".."),
  path.resolve(__dirname, "../.."),
];

// GET /api/credit/reports/:id/download (admin / staff with credit permission)
// Same scope as the report list, so Business Managers only get their own franchises' reports
const getCreditReportDownload = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid report id" });
    }

    const report = await CreditReport.findOne({
      _id: req.params.id,
      ...(await scopeFilter(req)),
    })
      .select("name bureau localPath reportUrl pdfStatus franchiseId")
      .lean();
    if (!report) return res.status(404).json({ message: "Report not found" });

    if (report.pdfStatus === "pending") {
      return res
        .status(409)
        .json({ message: "PDF is still being generated. Try again in a minute." });
    }

    const safeBase = `${(report.name || "Report").replace(/[^a-z0-9]+/gi, "_")}_${(report.bureau || "credit").toUpperCase()}_Report`;
    const downloadName = `${safeBase}.pdf`;

    // Count the download for the Report Section stats (never blocks the file)
    ReportDownload.create({
      userId: req.user._id,
      userName: req.user.name,
      reportType: "credit report",
      fileName: downloadName,
      franchiseId: report.franchiseId,
    }).catch((err) => console.error("Report download log failed:", err.message));

    if (report.localPath) {
      const relative = report.localPath.replace(/^\/+/, "");
      for (const root of REPORT_FILE_ROOTS) {
        const filePath = path.resolve(root, relative);
        // Never serve anything outside the allowed roots
        if (!filePath.startsWith(root + path.sep)) continue;
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          return res.download(filePath, downloadName);
        }
      }
    }

    if (report.reportUrl) {
      const upstream = await axios.get(report.reportUrl, {
        responseType: "stream",
        timeout: 30000,
      });
      res.setHeader("Content-Type", upstream.headers["content-type"] || "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${downloadName}"`);
      return upstream.data.pipe(res);
    }

    return res.status(404).json({ message: "No report file available" });
  } catch (error) {
    console.error("Credit report download error:", error.message);
    res.status(500).json({ message: "Failed to download report", error: error.message });
  }
};

const getAllCreditReports = async (req, res) => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const search = req.query.search?.trim() || "";
    const bureau = req.query.bureau?.trim() || "";
    const skip = (page - 1) * limit;
    // Business Managers only see reports of franchises they own ({} for admins)
    const filter = { ...(await scopeFilter(req)) };
    if (search) {
      const matchingFranchises = await Franchise.find({
        businessName: { $regex: search, $options: "i" },
      }).select("_id");
      const franchiseIds = matchingFranchises.map((f) => f._id);

      filter.$or = [
        { name: { $regex: search, $options: "i" } },
        { mobile: { $regex: search, $options: "i" } },
        { franchiseName: { $regex: search, $options: "i" } },
        { pan: { $regex: search, $options: "i" } },
      ];

      if (franchiseIds.length > 0) {
        filter.$or.push({ franchiseId: { $in: franchiseIds } });
      }
    }
    if (bureau) {
      filter.bureau = { $regex: new RegExp(`^${bureau}$`, "i") };
    }
    const reports = await CreditReport.find(filter)
      .select(
        "name mobile score bureau reportUrl localPath pdfStatus franchiseName city state createdAt userId franchiseId pan",
      )
      .populate({
        path: "userId",
        select: "name email role subRole staffCode staffRole",
        populate: { path: "staffRole", select: "name" },
      })
      .populate({
        path: "franchiseId",
        select: "businessName franchiseCode",
      })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .allowDiskUse(true)
      .lean();

    // Where the report came from:
    // - franchise code when generated from a franchise panel
    // - employee role name + employee name/staff code when a staff member generated it
    // - "Admin" when a super admin generated it
    // - "Website" for public reports (no user and no franchise)
    const reportsWithSource = reports.map((r) => {
      const creator = r.userId;
      const isEmployee =
        !r.franchiseId && creator?.role === "admin" && Boolean(creator.staffRole || creator.staffCode);

      let createdFrom = "Website";
      if (r.franchiseId?.franchiseCode) {
        createdFrom = r.franchiseId.franchiseCode;
      } else if (isEmployee) {
        createdFrom = creator.staffRole?.name || creator.subRole || "Staff";
      } else if (creator) {
        createdFrom = "Admin";
      }

      return {
        ...r,
        createdFrom,
        createdByEmployee: isEmployee
          ? {
              name: creator.name,
              staffCode: creator.staffCode || null,
              roleName: creator.staffRole?.name || null,
            }
          : null,
      };
    });

    const total = await CreditReport.countDocuments(filter);

    return res.status(200).json({
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      reports: reportsWithSource,
    });
  } catch (error) {
    return res.status(500).json({
      message: "Server error",
      error: error.message,
    });
  }
};
//get particular franchise record
// Get all reports of a particular franchise
const getFranchiseReports = async (req, res) => {
  try {
    const { franchiseId } = req.params;

    if (!(await ownsFranchise(req, franchiseId))) {
      return res.status(403).json({
        success: false,
        message: "You can only view reports of your own franchises",
      });
    }

    const reports = await CreditReport.find({
      franchiseId,
    })
      .select(
        "name mobile score bureau reportUrl localPath city state pan createdAt",
      )
      .sort({ createdAt: -1 })
      .lean();

    res.status(200).json({
      success: true,
      franchiseId,
      totalReports: reports.length,
      reports,
    });
  } catch (error) {
    res.status(500).json({
      message: "Server error",
      error: error.message,
    });
  }
};

// Get credit report by ID
const getCreditReportById = async (req, res) => {
  try {
    const report = await CreditReport.findById(req.params.id)
      .populate("userId", "name email")
      .populate("franchiseId", "businessName");

    if (!report) {
      return res.status(404).json({ message: "Credit report not found" });
    }

    // Check permissions
    if (
      req.user.role === "franchise_user" &&
      report.franchiseId.toString() !== req.user.franchiseId.toString()
    ) {
      return res.status(403).json({ message: "Access denied" });
    }

    res.json(report);
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Update Surepass API key (admin only)
const updateSurepassApiKey = async (req, res) => {
  try {
    const { apiKey } = req.body;

    let setting = await Setting.findOne({ key: "surepass_api_key" });

    if (setting) {
      setting.value = apiKey;
      await setting.save();
    } else {
      setting = new Setting({
        key: "surepass_api_key",
        value: apiKey,
        description: "Surepass API Key for credit checks",
      });
      await setting.save();
    }

    res.json({
      message: "Surepass API key updated successfully",
      setting,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Get IndiConnect keys (admin only, masked)
const getIndiconnectKeys = async (req, res) => {
  try {
    const keys = [
      "indiconnect_base_url",
      "indiconnect_service_key",
      "indiconnect_auth",
      "indiconnect_cibil_provider_code",
      "indiconnect_crif_provider_code",
      "indiconnect_experian_provider_code",
    ];
    const out = {};
    for (const k of keys) {
      const s = await Setting.findOne({ key: k });
      const v = s ? String(s.value) : process.env[k.toUpperCase()] || null;
      out[k] = v
        ? { hasValue: true, masked: `${v.slice(0, 4)}...${v.slice(-4)}` }
        : { hasValue: false, masked: null };
    }
    // also report env-effective provider code fallback chain
    out.effective_cibil_provider_code = await (async () =>
      (await getIndiconnectCibilConfig()).providerCode)();
    out.effective_crif_provider_code = await (async () =>
      (await getIndiconnectConfig("crif")).providerCode)();
    out.effective_experian_provider_code = await (async () =>
      (await getIndiconnectConfig("experian")).providerCode)();
    res.json({ message: "IndiConnect keys retrieved", keys: out });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Update IndiConnect keys (admin only)
// body: { base_url?, service_key?, auth?, cibil_provider_code?, crif_provider_code?, experian_provider_code? }
const updateIndiconnectKeys = async (req, res) => {
  try {
    const map = {
      base_url: "indiconnect_base_url",
      service_key: "indiconnect_service_key",
      auth: "indiconnect_auth",
      cibil_provider_code: "indiconnect_cibil_provider_code",
      crif_provider_code: "indiconnect_crif_provider_code",
      experian_provider_code: "indiconnect_experian_provider_code",
    };
    const updated = [];
    for (const [bodyKey, settingKey] of Object.entries(map)) {
      if (req.body[bodyKey] !== undefined && req.body[bodyKey] !== "") {
        let s = await Setting.findOne({ key: settingKey });
        if (s) {
          s.value = req.body[bodyKey];
          await s.save();
        } else {
          s = new Setting({
            key: settingKey,
            value: req.body[bodyKey],
            description: `IndiConnect ${bodyKey}`,
          });
          await s.save();
        }
        updated.push(settingKey);
      }
    }
    res.json({ message: "IndiConnect keys updated", updated });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Get Digi CIBIL keys (admin only, masked)
const getDigiKeys = async (req, res) => {
  try {
    const keys = [
      "digi_base_url",
      "digi_partner_id",
      "digi_secret_key",
      "digi_endpoint",
    ];
    const out = {};
    for (const k of keys) {
      const s = await Setting.findOne({ key: k });
      const v = s ? String(s.value) : process.env[k.toUpperCase()] || null;
      out[k] = v
        ? { hasValue: true, masked: `${v.slice(0, 4)}...${v.slice(-4)}` }
        : { hasValue: false, masked: null };
    }
    res.json({ message: "Digi keys retrieved", keys: out });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Update Digi CIBIL keys (admin only)
// body: { base_url?, partner_id?, secret_key?, endpoint? }
const updateDigiKeys = async (req, res) => {
  try {
    const map = {
      base_url: "digi_base_url",
      partner_id: "digi_partner_id",
      secret_key: "digi_secret_key",
      endpoint: "digi_endpoint",
    };
    const updated = [];
    for (const [bodyKey, settingKey] of Object.entries(map)) {
      if (req.body[bodyKey] !== undefined && req.body[bodyKey] !== "") {
        let s = await Setting.findOne({ key: settingKey });
        if (s) {
          s.value = req.body[bodyKey];
          await s.save();
        } else {
          s = new Setting({
            key: settingKey,
            value: req.body[bodyKey],
            description: `Digi ${bodyKey}`,
          });
          await s.save();
        }
        updated.push(settingKey);
      }
    }
    res.json({ message: "Digi keys updated", updated });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

//Get report for a particular user with customer Id

const getSingleCreditReports = async (req, res) => {
  try {
    const { pan } = req.params;

    const report = await CreditReport.findOne({ pan })
      .populate("userId", "name email")
      .populate("franchiseId", "businessName");

    // Not found
    if (!report) {
      return res.status(404).json({
        success: false,
        message: "Credit report not found",
      });
    }

    // Custom response
    const formattedReport = {
      _id: report._id,

      panCard: report.pan,

      bureau: report.bureau,

      creditScore: report.score,

      date: report.createdAt,

      reportUrl: report.reportUrl,
    };

    res.status(200).json({
      success: true,
      data: formattedReport,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};

//Post api logic for cibil (indiconnect/digi/surepass), crif, experian, equifax
const checkCreditScoreV2 = async (req, res) => {
  try {
    // VALIDATION
    const { error } = creditCheckSchema.validate(req.body, {
      abortEarly: false,
    });

    if (error) {
      return res.status(400).json({
        message: "Validation error",
        details: error.details.map((d) => d.message),
      });
    }

    // REQUEST BODY
    let {
      name,
      mobile,
      bureau = "cibil",
      cibilApiType = "indiconnect",
      crifApiType = "indiconnect",
      experianApiType = "indiconnect",
      equifaxApiType = "surepass",
      pan,
      dob,
      gender,
    } = req.body;

    // Legacy cached frontends may still send "ongrid" — route to IndiConnect
    if (cibilApiType === "ongrid") cibilApiType = "indiconnect";

    let response;

    // API KEYS
    const surepassApiKey = await getSurepassApiKeyValue();

    // =========================
    // CIBIL -> INDICONNECT (same cutover as franchise /credit/check)
    // =========================
    if (bureau === "cibil" && cibilApiType === "indiconnect") {
      const cfg = await getIndiconnectCibilConfig();
      if (!cfg.serviceKey || !cfg.auth || !cfg.providerCode) {
        return res.status(500).json({
          message:
            "IndiConnect CIBIL credentials not configured (service-key / auth / provider code)",
        });
      }
      const ep = cfg.endpoint.startsWith("/")
        ? cfg.endpoint
        : `/${cfg.endpoint}`;
      const url = `${cfg.baseUrl}${ep}`;
      const payload = indiconnectClient.buildCibilPayload({
        pan,
        name,
        mobile,
      });
      response = await axios.post(url, payload, {
        headers: {
          "Content-Type": "application/json",
          "service-key": cfg.serviceKey,
          Authorization: cfg.auth,
          providercode: cfg.providerCode,
        },
        timeout: 60000,
      });
      response.__indiconnect = indiconnectClient.parseCibilResponse(
        response.data,
      );
      response.__indiconnectBureau = "cibil";
      {
        const failReason = indiconnectClient.indiconnectFailed(
          response.__indiconnect,
        );
        if (failReason) {
          return res.status(502).json({
            success: false,
            message: failReason,
            provider: "indiconnect",
            apiType: "indiconnect",
            error: response.__indiconnect.error || null,
            txnId: response.__indiconnect.txn_id || null,
          });
        }
      }
      console.log(
        `IndiConnect V2 CIBIL: score=${response.__indiconnect.score ?? "null"} pdf=${response.__indiconnect.pdfUrl ? "yes" : "no"} html=${response.__indiconnect.htmlUrl ? "yes" : "no"} bureau=${response.__indiconnect.bureauStatus}/${response.__indiconnect.bureauMessage} txn=${response.__indiconnect.txn_id}`,
      );
    }

    // =========================
    // CIBIL -> DIGI (VerifyHub-compatible v7 contract)
    // =========================
    else if (bureau === "cibil" && cibilApiType === "digi") {
      const digiCfg = await getDigiConfig();
      if (!digiCfg.baseUrl || !digiCfg.partnerId || !digiCfg.secretKey) {
        return res.status(500).json({
          message:
            "Digi CIBIL credentials not configured (base url / partner id / secret key)",
        });
      }
      const saveDigiFailedRow = async (reportData) => {
        const failedReport = new CreditReport({
          userId: req.user?.id,
          franchiseId: req.user?.franchiseId,
          name,
          mobile,
          pan,
          score: null,
          bureau: "cibil",
          reportData,
          reportUrl: null,
          pdfStatus: "failed",
        });
        await failedReport.save();
        return failedReport;
      };
      let digiRes;
      try {
        console.log(
          `DIGI REQ url=${String(digiCfg.baseUrl).replace(/\/$/, "")}${digiCfg.endpoint.startsWith("/") ? digiCfg.endpoint : `/${digiCfg.endpoint}`} partnerId=${String(digiCfg.partnerId).trim()} pan=${String(pan || "").toUpperCase()}`,
        );
        digiRes = await digiApiClient.makeCibilRequest(
          { pan, name, mobile },
          digiCfg,
        );
      } catch (digiErr) {
        const st = digiErr.response?.status;
        // Raw provider error, server-side only (never forwarded to client).
        // Critical for diagnosing auth failures (wrong host, IP block, bad
        // partnerId, expired/skewed token, etc.).
        console.error("DIGI ERROR status:", st ?? digiErr.code ?? "none");
        try {
          console.error(
            "DIGI ERROR data:",
            JSON.stringify(digiErr.response?.data ?? null).slice(0, 2000),
          );
        } catch (logErr) {
          console.error("DIGI ERROR data: <unserializable>");
        }
        const dmsg =
          digiErr.response?.data?.message ||
          digiErr.message ||
          "Digi check failed";
        // Auth failures are free — no Failed row (VerifyHub parity)
        if (digiApiClient.isDigiAuthFailure(st, dmsg)) {
          return res.status(502).json({
            success: false,
            message: "Bureau authentication failed. Please try again later.",
            provider: "digi",
            apiType: "digi",
          });
        }
        const failedReport = await saveDigiFailedRow(
          digiErr.response?.data || { message: digiErr.message },
        );
        if (digiErr.code === "ETIMEDOUT" || digiErr.code === "ECONNABORTED") {
          return res.status(504).json({
            success: false,
            message:
              "Request timeout when connecting to Digi CIBIL. Please try again later.",
            provider: "digi",
            apiType: "digi",
            creditReportId: failedReport._id,
          });
        }
        if (digiErr.isAxiosError && !digiErr.response) {
          return res.status(502).json({
            success: false,
            message: "Network error when connecting to Digi CIBIL.",
            provider: "digi",
            apiType: "digi",
            creditReportId: failedReport._id,
          });
        }
        if (st === 429) {
          return res.status(429).json({
            success: false,
            message: "Too many requests to Digi CIBIL. Please try again later.",
            provider: "digi",
            apiType: "digi",
            creditReportId: failedReport._id,
          });
        }
        return res.status(st || 500).json({
          success: false,
          message: dmsg,
          provider: "digi",
          apiType: "digi",
          error: digiErr.response?.data || null,
          creditReportId: failedReport._id,
        });
      }
      const digiParsed = digiApiClient.parseDigiResponse(digiRes.data);
      // Empty cibilData = no bureau record — Failed row + normalized message
      // so the franchise/admin no-record handling keeps working unchanged.
      if (!digiParsed.hasResult) {
        const failedReport = await saveDigiFailedRow(digiRes.data);
        return res.status(404).json({
          success: false,
          message: "No Bureau Record Found For The Provided Inputs.",
          provider: "digi",
          apiType: "digi",
          creditReportId: failedReport._id,
        });
      }
      response = digiRes;
      response.__digi = digiParsed;
      response.__digiBureau = "digi";
      console.log(
        `Digi V2 CIBIL: score=${digiParsed.score ?? "null"} bureauMessage=${digiParsed.bureauMessage ?? "-"}`,
      );
    }

    // =========================
    // CIBIL -> SUREPASS
    // =========================
    else if (bureau === "cibil" && cibilApiType === "surepass") {
      const bureauConfig = getBureauConfig("cibil");

      const requestData = bureauConfig.formatData({
        name,
        mobile,
        pan,
      });

      response = await surepassClient.makeCreditCheckRequest(
        surepassApiKey,
        bureauConfig.endpoint,
        requestData,
      );
    }

    // =========================
    // CIBIL -> FINPASS (admin only)
    // =========================
    else if (bureau === "cibil" && cibilApiType === "finpass") {
      if (req.user?.role !== "admin") {
        return res.status(403).json({
          message: "Finpass CIBIL is available to admins only",
        });
      }
      if (!pan) {
        return res.status(400).json({
          message: "PAN is required for Finpass CIBIL",
        });
      }

      try {
        const finpassBody = await finpassClient.fetchCibilReport({
          pan: String(pan).toUpperCase(),
          name,
          mobile,
          gender: String(gender || "").trim().toLowerCase(),
        });
        response = { data: finpassBody };
        response.__finpass = finpassClient.parseCibilResponse(finpassBody);
      } catch (finpassErr) {
        if (finpassErr.code === "FINPASS_NOT_CONFIGURED") {
          return res.status(500).json({
            message: "Finpass credentials not configured (FINPASS_API_KEY / FINPASS_API_SECRET)",
          });
        }
        // Raw provider error stays server-side
        console.error(
          "FINPASS ERROR status:",
          finpassErr.response?.status ?? finpassErr.code ?? "none",
          JSON.stringify(finpassErr.response?.data ?? null).slice(0, 2000),
        );
        return res.status(finpassErr.response?.status || 502).json({
          success: false,
          message:
            finpassErr.response?.data?.message ||
            finpassErr.message ||
            "Finpass CIBIL check failed",
          provider: "finpass",
          apiType: "finpass",
        });
      }
      console.log(
        `Finpass CIBIL: score=${response.__finpass.score ?? "null"} report=${response.__finpass.reportUrl ? "yes" : "no"}`,
      );
    }

    // =========================
    // CRIF / EXPERIAN / EQUIFAX -> FINPASS (admin picker)
    // =========================
    else if (
      (bureau === "crif" && crifApiType === "finpass") ||
      (bureau === "experian" && experianApiType === "finpass") ||
      (bureau === "equifax" && equifaxApiType === "finpass")
    ) {
      if (req.user?.role !== "admin") {
        return res.status(403).json({
          message: "Finpass is available to admins only",
        });
      }
      if (!pan) {
        return res.status(400).json({
          message: `PAN is required for Finpass ${bureau.toUpperCase()}`,
        });
      }

      try {
        const finpassBody = await finpassClient.fetchBureauReport({
          bureau,
          pan: String(pan).toUpperCase(),
          name,
          mobile,
          gender: String(gender || "").trim().toLowerCase(),
        });
        response = { data: finpassBody };
        response.__finpass = finpassClient.parseBureauResponse(finpassBody, bureau);
      } catch (finpassErr) {
        if (finpassErr.code === "FINPASS_NOT_CONFIGURED") {
          return res.status(500).json({
            message: "Finpass credentials not configured (FINPASS_API_KEY / FINPASS_API_SECRET)",
            provider: "finpass",
            apiType: "finpass",
          });
        }
        return res.status(finpassErr.response?.status || 502).json({
          message:
            finpassErr.response?.data?.message ||
            finpassErr.message ||
            `Finpass ${bureau.toUpperCase()} check failed`,
          provider: "finpass",
          apiType: "finpass",
        });
      }
      console.log(
        `Finpass ${bureau.toUpperCase()}: score=${response.__finpass.score ?? "null"} report=${response.__finpass.reportUrl ? "yes" : "no"}`,
      );
    }

    // =========================
    // CRIF -> INDICONNECT (default) or SUREPASS (picker)
    // =========================
    else if (bureau === "crif" && crifApiType === "surepass") {
      if (!surepassApiKey) {
        return res.status(500).json({
          message: "Surepass API key not configured",
        });
      }
      const bureauConfig = getBureauConfig("crif");
      const requestData = bureauConfig.formatData({
        name,
        mobile,
        pan,
      });
      response = await surepassClient.makeCreditCheckRequest(
        surepassApiKey,
        bureauConfig.endpoint,
        requestData,
      );
      console.log("Surepass V2 CRIF response received");
    } else if (bureau === "crif") {
      const cfg = await getIndiconnectConfig(bureau);
      if (!cfg.serviceKey || !cfg.auth || !cfg.providerCode) {
        return res.status(500).json({
          message: `IndiConnect ${bureau.toUpperCase()} credentials not configured (service-key / auth / provider code)`,
        });
      }
      const ep = cfg.endpoint.startsWith("/")
        ? cfg.endpoint
        : `/${cfg.endpoint}`;
      const payload = indiconnectClient.buildCrifPayload({
        pan,
        name,
        mobile,
      });
      response = await axios.post(`${cfg.baseUrl}${ep}`, payload, {
        headers: {
          "Content-Type": "application/json",
          "service-key": cfg.serviceKey,
          Authorization: cfg.auth,
          providercode: cfg.providerCode,
        },
        timeout: 60000,
      });
      response.__indiconnect = indiconnectClient.parseCrifResponse(
        response.data,
      );
      response.__indiconnectBureau = bureau;
      {
        const failReason = indiconnectClient.indiconnectFailed(
          response.__indiconnect,
        );
        if (failReason) {
          return res.status(502).json({
            success: false,
            message: failReason,
            error: response.__indiconnect.error || null,
            txnId: response.__indiconnect.txn_id || null,
          });
        }
      }
      console.log(
        `IndiConnect V2 ${bureau.toUpperCase()}: score=${response.__indiconnect.score ?? "null"} pdf=${response.__indiconnect.reportUrl ? "yes" : "no"} bureau=${response.__indiconnect.bureauStatus}/${response.__indiconnect.bureauMessage} txn=${response.__indiconnect.txn_id}`,
      );
    }

    // =========================
    // EXPERIAN -> SOFT-PULL (default) or SUREPASS (picker)
    // =========================
    else if (bureau === "experian" && experianApiType === "surepass") {
      if (!surepassApiKey) {
        return res.status(500).json({
          message: "Surepass API key not configured",
        });
      }
      // Surepass Experian needs only name/mobile/pan — no pincode/dob,
      // no two-word-name rule (unlike the IndiConnect Soft-Pull path).
      const bureauConfig = getBureauConfig("experian");
      const requestData = bureauConfig.formatData({
        name,
        mobile,
        pan,
      });
      response = await surepassClient.makeCreditCheckRequest(
        surepassApiKey,
        bureauConfig.endpoint,
        requestData,
      );
      console.log("Surepass V2 Experian response received");
    } else if (bureau === "experian") {
      const { dob: v2dob, pincode: v2pincode } = req.body;
      const missing = [];
      if (!v2pincode) missing.push("pincode");
      if (!v2dob) missing.push("dob");
      if (missing.length) {
        return res.status(400).json({
          message: "Missing required fields for Experian",
          missingFields: missing,
        });
      }
      const split = indiconnectClient.splitFullName(name);
      if (!split) {
        return res.status(400).json({
          message: "Full name must contain first and last name for Experian",
        });
      }
      try {
        const out = await runExperianSoftPull({
          firstName: split.firstName,
          lastName: split.lastName,
          mobile,
          panNumber: pan,
          dob:
            v2dob instanceof Date
              ? v2dob.toISOString().slice(0, 10)
              : String(v2dob).slice(0, 10),
          pincode: v2pincode,
          consentIp: req.ip,
        });
        response = out.response;
        response.__indiconnect = out.parsed;
        response.__indiconnectBureau = "experian";
      } catch (spErr) {
        const code = spErr.statusCode || 500;
        if (code === 502 || code === 504 || code === 429 || code === 503) {
          return res.status(code).json({
            success: false,
            message: spErr.body?.message || spErr.message,
            error: spErr.body?.error || null,
            txnId: spErr.body?.txnId || null,
          });
        }
        throw spErr;
      }
    }

    // =========================
    // OTHER BUREAUS (equifax and legacy cibil variants -> Surepass)
    // =========================
    else {
      const bureauConfig = getBureauConfig(bureau);

      const requestData = bureauConfig.formatData({
        name,
        mobile,
        pan,
      });

      response = await surepassClient.makeCreditCheckRequest(
        surepassApiKey,
        bureauConfig.endpoint,
        requestData,
      );
    }

    // =========================
    // SCORE
    // =========================
    let score = null;

    if (bureau === "cibil" && cibilApiType === "indiconnect") {
      score = response.__indiconnect?.score ?? null;
    } else if (bureau === "cibil" && cibilApiType === "digi") {
      score = response.__digi?.score ?? null;
    } else if (
      response.__indiconnectBureau === "crif" ||
      response.__indiconnectBureau === "experian"
    ) {
      score = response.__indiconnect.score;
    } else if (response.__finpass) {
      score = response.__finpass.score;
    } else {
      score =
        response?.data?.data?.score ||
        response?.data?.data?.credit_score ||
        null;
    }

    // =========================
    // REPORT URL
    // =========================
    let reportUrl = null;

    if (bureau === "cibil" && cibilApiType === "indiconnect") {
      // Prefer the direct PDF link; fall back to the CIBIL web page link
      reportUrl =
        response.__indiconnect?.pdfUrl ||
        response.__indiconnect?.htmlUrl ||
        null;
    } else if (bureau === "cibil" && cibilApiType === "digi") {
      // Digi v7 returns bureau JSON only — our styled PDF is rendered locally below
      reportUrl = null;
    } else if (
      response.__indiconnectBureau === "crif" ||
      response.__indiconnectBureau === "experian"
    ) {
      reportUrl = response.__indiconnect.reportUrl;
    } else if (response.__finpass) {
      reportUrl = response.__finpass.reportUrl;
    } else {
      reportUrl =
        response?.data?.data?.report_url ||
        response?.data?.data?.pdf_url ||
        response?.data?.data?.credit_report_link ||
        null;
    }

    // =========================
    // SAVE IN DATABASE
    // =========================
    const isV2IndiconnectCibil =
      bureau === "cibil" && cibilApiType === "indiconnect";
    const isV2DigiCibil = bureau === "cibil" && cibilApiType === "digi";
    const creditReport = new CreditReport({
      userId: req.user?.id,
      franchiseId: req.user?.franchiseId,

      name,
      mobile,
      pan,

      score,
      bureau,

      reportData: response.data,
      reportUrl,
      // IndiConnect CIBIL with a report URL: direct PDF links download inline;
      // htmlUrl-only rows are rendered to PDF in background after responding
      ...(isV2IndiconnectCibil && reportUrl ? { pdfStatus: "pending" } : {}),
    });

    await creditReport.save();

    // Finpass CIBIL: render our styled PDF from the Finpass JSON (same template).
    // On failure the provider's report link is downloaded below as a fallback.
    if (
      bureau === "cibil" &&
      cibilApiType === "finpass" &&
      response.__finpass?.cibilData &&
      !creditReport.localPath
    ) {
      try {
        const gen = await finpassCibilPdf.generateFinpassCibilPdf(
          response.__finpass.cibilData,
          response.__finpass.score,
          String(creditReport._id),
        );
        if (!gen?.success || !gen.relativePath) {
          throw new Error("CIBIL PDF service did not return a file");
        }
        creditReport.localPath = gen.relativePath;
        creditReport.pdfStatus = "ready";
        await creditReport.save();
        console.log(`Finpass CIBIL PDF generated (score ${response.__finpass.score ?? "null"})`);
      } catch (genErr) {
        console.error("FINPASS CIBIL PDF GENERATE FAILED", genErr.message);
      }
    }

    // IndiConnect CIBIL: render our styled PDF from the bureau JSON — same
    // reference layout the partner panel gets (shared cibilStyledPdf).
    if (
      isV2IndiconnectCibil &&
      response.__indiconnect?.cibilData &&
      !creditReport.localPath
    ) {
      try {
        const gen = await cibilStyledPdf.generateCibilPdf(
          response.__indiconnect,
          {
            name,
            mobile,
            pan,
            dob,
            gender,
            txnId: response.__indiconnect?.txn_id,
          },
        );
        if (gen) {
          const reportsDir = path.join(__dirname, "../reports");
          if (!fs.existsSync(reportsDir)) {
            fs.mkdirSync(reportsDir, { recursive: true });
          }
          const filename = `credit_report_${creditReport._id}_${Date.now()}.pdf`;
          fs.writeFileSync(path.join(reportsDir, filename), gen.buffer);
          creditReport.localPath = `/reports/${filename}`;
          creditReport.pdfStatus = "ready";
          await creditReport.save();
          console.log(
            `CIBIL styled PDF generated (V2): ${filename} (score ${gen.model.score})`,
          );
        }
      } catch (genErr) {
        console.error("CIBIL STYLED PDF FAILED (V2):", genErr.message);
      }
    }

    // Experian Soft-Pull: render our styled PDF from the bureau JSON.
    if (
      response.__indiconnectBureau === "experian" &&
      response.__indiconnect &&
      !creditReport.localPath
    ) {
      try {
        const gen = await generateExperianPdf(response.__indiconnect, {
          name,
          mobile,
          pan,
        });
        if (gen) {
          const reportsDir = path.join(__dirname, "../reports");
          if (!fs.existsSync(reportsDir)) {
            fs.mkdirSync(reportsDir, { recursive: true });
          }
          const filename = `credit_report_${creditReport._id}_${Date.now()}.pdf`;
          fs.writeFileSync(path.join(reportsDir, filename), gen.buffer);
          creditReport.localPath = `/reports/${filename}`;
          await creditReport.save();
          console.log(
            `Experian V2 styled PDF generated: ${filename} (score ${gen.model.score})`,
          );
        }
      } catch (genErr) {
        console.log("EXPERIAN PDF GENERATE FAILED", genErr.message);
      }
    }

    // Digi CIBIL: render the shared CIBIL HTML template to PDF from the
    // bureau JSON (Digi returns cibilData, not a PDF link).
    if (isV2DigiCibil && response.__digi?.cibilData && !creditReport.localPath) {
      try {
        const generated = await generateCibilPdf(
          {
            data: {
              cibilData: response.__digi.cibilData,
              verify: response.data?.verify || response.data?.data?.verify || {},
            },
          },
          String(creditReport._id),
        );

        if (!generated?.success || !generated.filePath) {
          throw new Error("CIBIL PDF service did not return a file");
        }

        creditReport.localPath = generated.relativePath || generated.pdfUrl;
        creditReport.pdfStatus = "ready";
        await creditReport.save();
        console.log(
          `Digi V2 CIBIL PDF generated: ${generated.fileName} (score ${response.__digi.score ?? "null"})`,
        );
      } catch (genErr) {
        console.error("DIGI CIBIL PDF GENERATE FAILED", genErr.message);
        creditReport.pdfStatus = "failed";
        await creditReport.save().catch(() => { });
      }
    }

    // =========================
    // DOWNLOAD PDF LOCALLY
    // =========================
    // Direct PDF links download inline; IndiConnect htmlUrl-only rows use the
    // background renderer (never download an HTML page as .pdf).
    if (
      reportUrl &&
      !creditReport.localPath &&
      (!isV2IndiconnectCibil || !indiconnectClient.isHtmlReportUrl(reportUrl))
    ) {
      let localFilePath;

      try {
        const reportsDir = path.join(__dirname, "../reports");

        if (!fs.existsSync(reportsDir)) {
          fs.mkdirSync(reportsDir, { recursive: true });
        }

        const filename = `credit_report_${creditReport._id}_${Date.now()}.pdf`;
        localFilePath = path.join(reportsDir, filename);

        const pdfResponse = await axios({
          method: "GET",
          url: reportUrl,
          responseType: "stream",
          timeout: 30000,
        });

        const writer = fs.createWriteStream(localFilePath);

        await new Promise((resolve, reject) => {
          pdfResponse.data.on("error", reject);
          writer.on("error", reject);
          writer.on("finish", resolve);

          pdfResponse.data.pipe(writer);
        });

        // Verify the file is actually a PDF.
        if (!isValidPdf(localFilePath)) {
          throw new Error(
            "Downloaded report is not a valid PDF; expected %PDF- signature",
          );
        }

        // Save the local path only after validation succeeds.
        creditReport.localPath = `/reports/${filename}`;
        await creditReport.save();

        console.log(`PDF downloaded and validated: ${filename}`);
      } catch (downloadError) {
        console.error("PDF DOWNLOAD ERROR:", downloadError.message);

        // Remove incomplete or invalid files.
        if (localFilePath && fs.existsSync(localFilePath)) {
          try {
            fs.unlinkSync(localFilePath);
          } catch (cleanupError) {
            console.error("PDF CLEANUP ERROR:", cleanupError.message);
          }
        }
      }
    }

    // =========================
    // FINAL RESPONSE
    // =========================
    // IndiConnect CIBIL htmlUrl-only rows render to local PDF in background
    // (non-blocking, link fallback on failure). Skipped when a styled PDF was
    // already generated above so the raw render never overwrites localPath.
    if (
      isV2IndiconnectCibil &&
      reportUrl &&
      !creditReport.localPath &&
      indiconnectClient.isHtmlReportUrl(reportUrl)
    ) {
      cibilPdfService.renderCibilPdfInBackground(
        CreditReport,
        creditReport._id,
        reportUrl,
      );
    }

    const v2NoCibilRecord =
      isV2IndiconnectCibil &&
      (response.__indiconnect?.bureauStatus === 2 ||
        /no\s*record\s*found/i.test(
          response.__indiconnect?.bureauMessage || "",
        ));

    return res.status(200).json({
      message: v2NoCibilRecord
        ? "No CIBIL record found for these details"
        : `${bureau.toUpperCase()} report fetched successfully`,
      apiType:
        bureau === "crif"
          ? crifApiType
          : bureau === "experian"
            ? experianApiType
            : bureau === "equifax"
              ? equifaxApiType
              : cibilApiType,
      provider:
        response.__finpass
          ? "finpass"
          : isV2DigiCibil
            ? "digi"
            : response.__indiconnectBureau
              ? "indiconnect"
              : "surepass",

      creditReport: {
        id: creditReport._id,
        name: creditReport.name,
        mobile: creditReport.mobile,
        pan: creditReport.pan,

        bureau: creditReport.bureau,
        score: creditReport.score,

        reportUrl: creditReport.reportUrl,
        localPath: creditReport.localPath,
        pdfStatus: creditReport.pdfStatus || null,
        txnId: response.__indiconnect?.txn_id || null,

        createdAt: creditReport.createdAt,
      },

      data: response.data,
    });
  } catch (apiError) {
    console.log("FULL API ERROR");
    console.log(apiError);

    // TIMEOUT
    if (apiError.code === "ETIMEDOUT" || apiError.code === "ECONNABORTED") {
      return res.status(504).json({
        message: "Request timeout",
        error: "TIMEOUT_ERROR",
      });
    }

    // NETWORK ERROR
    if (apiError.isAxiosError && !apiError.response) {
      return res.status(502).json({
        message: "Network error",
        error: "NETWORK_ERROR",
      });
    }

    // RATE LIMIT
    if (apiError?.response?.status === 429) {
      return res.status(429).json({
        message: "Too many requests",
        error: "RATE_LIMIT_EXCEEDED",
      });
    }

    if (apiError?.response) {
      return res.status(apiError.response.status).json({
        success: false,

        message: apiError.response.data?.message || "Credit check failed",

        error: apiError.response.data?.message_code || apiError.message,

        data: apiError.response.data?.data || null,
      });
    }

    // DEFAULT ERROR
    return res.status(500).json({
      message: "Credit bureau API failed",
      error: apiError.message,
    });
  }
};

// POST /api/credit/generate-experian-report
// Dedicated Experian Soft-Pull endpoint (auth required).
// Body: panNumber, fullName, mobileNumber, dob (YYYY-MM-DD), pincode,
//       customerConsent ("Y"), + optional email, stateName, cityName, orderId
const generateExperianReport = async (req, res) => {
  try {
    if (!req.user?._id && !req.user?.id) {
      return res.status(401).json({ message: "Unauthorized" });
    }
    const {
      panNumber,
      fullName,
      mobileNumber,
      email,
      dob,
      pincode,
      customerConsent,
    } = req.body;

    // 1. Required fields
    const missing = [];
    if (!panNumber) missing.push("panNumber");
    if (!fullName) missing.push("fullName");
    if (!mobileNumber) missing.push("mobileNumber");
    if (!dob) missing.push("dob");
    if (!pincode) missing.push("pincode");
    if (!customerConsent) missing.push("customerConsent");
    if (missing.length) {
      return res
        .status(400)
        .json({ message: "Missing required fields", missingFields: missing });
    }
    if (customerConsent !== "Y") {
      return res.status(400).json({
        message: "Customer consent is required (customerConsent must be 'Y')",
      });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dob))) {
      return res.status(400).json({
        message: "dob must be in YYYY-MM-DD format",
      });
    }
    const split = indiconnectClient.splitFullName(fullName);
    if (!split) {
      return res.status(400).json({
        message: "fullName must contain first and last name",
      });
    }
    const pan = String(panNumber).toUpperCase();

    // 2. Duplicate check (15-day mobile/PAN window, franchise users)
    let franchise = null;
    if (req.user.role !== "admin") {
      const lastReport = await CreditReport.findOne({
        mobile: mobileNumber,
        pan,
        bureau: "experian",
      }).sort({ createdAt: -1 });
      if (lastReport) {
        const diffDays =
          (new Date() - new Date(lastReport.createdAt)) / (1000 * 60 * 60 * 24);
        if (diffDays < 15) {
          const remainingDays = Math.ceil(15 - diffDays);
          return res.status(400).json({
            message: `This report has already been downloaded. Try again after ${remainingDays} days.`,
          });
        }
      }
      franchise = await Franchise.findById(req.user.franchiseId);
      if (!franchise) {
        return res.status(404).json({ message: "Franchise not found" });
      }
      if (franchise.creditHold) {
        return res.status(403).json({
          code: "CREDIT_HOLD",
          message: "Your credits are on hold. Please contact admin.",
        });
      }
      if (franchise.credits < 1) {
        return res.status(400).json({
          message: "Insufficient credits to generate credit report",
        });
      }
    }

    // 3. Soft-Pull call
    let parsed;
    let rawData;
    try {
      const out = await runExperianSoftPull({
        firstName: split.firstName,
        lastName: split.lastName,
        mobile: mobileNumber,
        panNumber: pan,
        dob: String(dob).slice(0, 10),
        pincode,
        consentIp: req.ip,
      });
      parsed = out.parsed;
      rawData = out.response.data;
    } catch (spErr) {
      return res
        .status(spErr.statusCode || 500)
        .json(spErr.body || { message: spErr.message });
    }

    // 4. Save report row
    const creditReport = new CreditReport({
      userId: req.user.id || req.user._id,
      franchiseId: req.user.role === "admin" ? null : req.user.franchiseId,
      name: fullName,
      mobile: mobileNumber,
      email: email || undefined,
      pan,
      dob: new Date(dob),
      score: parsed.score,
      bureau: "experian",
      reportData: rawData,
      reportUrl: null,
    });
    await creditReport.save();

    // 5. Styled PDF from the bureau JSON

    // 5. Generate PDF using the raw Experian response
    let localPath = null;

    try {
      const rawExperianResult =
        rawData?.data?.verify?.result || rawData?.verify?.result || rawData;

      console.log("[EXPERIAN PDF] Raw response check:", {
        hasScore: Boolean(rawExperianResult?.SCORE?.FCIREXScore),
        hasAccounts: Array.isArray(
          rawExperianResult?.CAIS_Account?.CAIS_Account_DETAILS,
        ),
        topLevelKeys: Object.keys(rawExperianResult || {}),
      });

      if (!rawExperianResult?.SCORE) {
        throw new Error(
          "Raw Experian result not found. Check response.data nesting.",
        );
      }

      const pdfBuffer = await generateExperianPdf(
        rawExperianResult,
        String(creditReport._id),
      );

      if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
        throw new Error(
          `Invalid PDF output: ${pdfBuffer?.constructor?.name || typeof pdfBuffer
          }`,
        );
      }

      const reportsDir = path.resolve(__dirname, "..", "reports");
      fs.mkdirSync(reportsDir, { recursive: true });

      const filename = `credit_report_${creditReport._id}_${Date.now()}.pdf`;

      const outputPath = path.join(reportsDir, filename);

      fs.writeFileSync(outputPath, pdfBuffer);

      // Verify saved file
      const stats = fs.statSync(outputPath);

      if (stats.size === 0) {
        throw new Error("Saved Experian PDF is empty");
      }

      localPath = `/reports/${filename}`;

      creditReport.localPath = localPath;
      creditReport.pdfStatus = "ready";
      await creditReport.save();

      console.log("[EXPERIAN PDF] Generated successfully:", {
        outputPath,
        size: stats.size,
        pdfHeader: pdfBuffer.subarray(0, 5).toString(),
      });
    } catch (genErr) {
      console.error(
        "[EXPERIAN PDF] Generation failed:",
        genErr.stack || genErr.message,
      );

      creditReport.pdfStatus = "failed";
      await creditReport.save().catch((saveErr) => {
        console.error("Failed to update PDF status:", saveErr.message);
      });
    }

    if (!localPath) {
      return res.status(500).json({
        success: false,
        message: "Failed to generate Experian report PDF",
        creditReportId: creditReport._id,
      });
    }

    if (!localPath) {
      return res.status(500).json({
        message: "Failed to generate Experian report PDF",
        creditReportId: creditReport._id,
      });
    }

    // 6. Deduct credit post-success only
    let remainingCredits = null;
    if (req.user.role !== "admin" && franchise) {
      const charged = await Franchise.findOneAndUpdate(
        { _id: franchise._id, credits: { $gte: 1 }, creditHold: { $ne: true } },
        { $inc: { credits: -1 } },
        { new: true },
      );
      if (!charged) {
        return res.status(400).json({
          message: "Insufficient credits to generate credit report",
        });
      }
      remainingCredits = charged.credits;
    }

    // 7. Success response (their platform's shape)
    const cph = parsed.creditProfileHeader || {};
    return res.status(200).json({
      success: true,
      status: "success",
      creditReportId: creditReport._id,
      score: parsed.score,
      scoreConfidence: parsed.scoreConfidence,
      exactMatch: parsed.exactMatch,
      reportNumber: cph.ReportNumber ?? null,
      reportDate: cph.ReportDate ?? null,
      reportTime: cph.ReportTime ?? null,
      version: cph.Version ?? null,
      pdfUrl: localPath,
      remainingCredits,
      data: {
        header: parsed.header,
        userMessage: parsed.userMessage,
        totalCAPS: parsed.totalCaps,
        caisAccount: parsed.caisAccount,
        caps: parsed.caps,
        nonCreditCAPS: parsed.nonCreditCaps,
        currentApplication: parsed.currentApplication,
      },
    });
  } catch (error) {
    console.error("generateExperianReport error:", error);
    return res.status(500).json({
      message: "Server error",
      error: error.message,
    });
  }
};

module.exports = {
  checkCreditScore,
  checkCreditScorePublic, // Add the new public function
  getCreditReports,
  getAllCreditReports,
  getCreditReportDownload,
  getCreditReportById,
  getSurepassApiKey,
  updateSurepassApiKey,
  getSurepassApiKeyValue, // Export the helper function
  getIndiconnectKeys,
  updateIndiconnectKeys,
  getDigiKeys,
  updateDigiKeys,
  getDigiConfig,
  getIndiconnectCibilConfig,
  getIndiconnectConfig,
  isIndiconnectCibilBureau,
  getSingleCreditReports,
  checkCreditScoreV2,
  getFranchiseReports,
  generateExperianReport,
};

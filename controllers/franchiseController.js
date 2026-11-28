const escapeRegex = require("../utils/escapeRegex");
const Franchise = require("../models/Franchise");
const User = require("../models/User");
const BusinessForm = require("../models/BusinessForm");
const FranchiseCounter = require("../models/FranchiseCounter");
const Package = require("../models/Package");
const Joi = require("joi");
const { sendFranchiseApprovalEmail } = require("../utils/emailService");
const mongoose = require("mongoose");
const generateFranchiseCode = require("../utils/generateFranchiseCode");
const { resolveFranchiseAiLimit } = require("../utils/aiLimitService");
const { notifyPartnerRmDetails } = require("../utils/notifyRmDetails");
const {
  franchiseScope,
  ownsFranchise,
  resolveBusinessManagerId,
} = require("../utils/franchiseScope");
const { assignUnassignedFranchises } = require("../utils/assignBusinessManager");
const { fetchPanComprehensive: fetchSurepassPan, toPanDetails } = require("../utils/surepassPanClient");

// Validation schema for updating franchise profile
const franchiseProfileSchema = Joi.object({
  businessName: Joi.string().min(2).max(100).required(),
  ownerName: Joi.string().min(2).max(100).required(),
  email: Joi.string().email().required(),
  phone: Joi.string()
    .pattern(/^[0-9]{10}$/)
    .required(),
  alternatePhone: Joi.string()
    .pattern(/^[0-9]{10}$/)
    .allow("")
    .optional(),
  address: Joi.object({
    street: Joi.string().allow(""),
    city: Joi.string().allow(""),
    state: Joi.string().allow(""),
    pincode: Joi.string().allow(""),
    country: Joi.string().allow(""),
  }),
  panNumber: Joi.string()
    .pattern(/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/)
    .allow("")
    .optional(),
  bankAccountNumber: Joi.string()
    .pattern(/^\d{9,18}$/)
    .allow("")
    .optional(),
  bankIfscCode: Joi.string()
    .pattern(/^[A-Z]{4}0[A-Z0-9]{6}$/)
    .allow("")
    .optional(),
  certificateName: Joi.string().max(100).allow("").optional(),
  credits: Joi.number().integer().min(0).optional(),
  totalCreditsPurchased: Joi.number().integer().min(0).optional(),
  kycStatus: Joi.string()
    .valid("pending", "submitted", "approved", "rejected")
    .optional(),
  isActive: Joi.boolean().optional(),
  assignedPackages: Joi.array().items(Joi.string().allow(null)).optional(),
  allPackages: Joi.object({
    assigned: Joi.array().items(
      Joi.object({
        _id: Joi.string(),
        name: Joi.string(),
        price: Joi.number(),
        creditsIncluded: Joi.number(),
      }),
    ),
  }),
});

// Validation schema for PAN details
const panDetailsSchema = Joi.object({
  panNumber: Joi.string()
    .pattern(/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/)
    .required(),
});

// Validation schema for bank details
const bankDetailsSchema = Joi.object({
  bankAccountNumber: Joi.string()
    .pattern(/^\d{9,18}$/)
    .required(),
  bankIfscCode: Joi.string()
    .pattern(/^[A-Z]{4}0[A-Z0-9]{6}$/)
    .required(),
});

// Get franchise profile
const getFranchiseProfile = async (req, res) => {
  try {
    const franchise = await Franchise.findOne({ userId: req.user.id }).populate(
      "userId",
      "name email phone",
    );

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    res.json(franchise);
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

//get single franchise profile

const getSingleFranchise = async (req, res) => {
  try {
    const { franchiseCode } = req.params;

    // Franchises without an ID are opened by their database _id
    const lookup = mongoose.isValidObjectId(franchiseCode)
      ? { $or: [{ franchiseCode }, { _id: franchiseCode }] }
      : { franchiseCode };

    const franchise = await Franchise.findOne(lookup)
      .populate("userId", "name email phone lastLoginAt")
      .populate("assignedPackages", "name price creditsIncluded isActive")
      .populate("blacklistedBy", "name");

    if (!franchise) {
      return res.status(404).json({
        success: false,
        message: "Franchise not found",
      });
    }

    if (!(await ownsFranchise(req, franchise._id))) {
      return res.status(404).json({
        success: false,
        message: "Franchise not found",
      });
    }

    // const businesses = await BusinessForm.find({
    //   franchiseId: franchise._id,
    // });

    // AI usage comes from the purchased package, not the stored aiTotal field
    const plain = franchise.toObject();
    const aiInfo = resolveFranchiseAiLimit(plain);
    const aiUsage = {
      hasActivePackage: aiInfo.hasActivePackage,
      packageName: aiInfo.packageName,
      used: aiInfo.used,
      total: aiInfo.hasActivePackage ? (aiInfo.isUnlimited ? "Unlimited" : aiInfo.limit) : null,
    };

    return res.status(200).json({
      success: true,
      data: {
        ...plain,
        aiUsage,
        // businessHistory: businesses,
      },
    });
  } catch (error) {
    console.error("Get franchise error:", error);

    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};

module.exports = {
  getSingleFranchise,
};
// Update franchise profile
// const updateFranchiseProfile = async (req, res) => {
//   try {
//     // Validate request body
//     const { error } = franchiseProfileSchema.validate(req.body);
//     if (error) {
//       return res.status(400).json({
//         message: "Validation error",
//         details: error.details[0].message,
//       });
//     }

//     const franchise = await Franchise.findOne({ userId: req.user.id });
//     if (!franchise) {
//       return res.status(404).json({ message: "Franchise not found" });
//     }

//     // Update franchise
//     Object.assign(franchise, req.body);
//     await franchise.save();

//     res.json({
//       message: "Franchise profile updated successfully",
//       franchise,
//     });
//   } catch (error) {
//     res.status(500).json({ message: "Server error", error: error.message });
//   }
// };

// Apne existing email service se import karein.

const updateFranchiseProfile = async (req, res) => {
  try {
    const { error, value } = franchiseProfileSchema.validate(req.body, {
      abortEarly: true,
      stripUnknown: true,
    });

    if (error) {
      return res.status(400).json({
        success: false,
        message: "Validation error",
        details: error.details[0].message,
      });
    }

    const franchise = await Franchise.findOne({
      userId: req.user.id,
    });

    if (!franchise) {
      return res.status(404).json({
        success: false,
        message: "Franchise not found",
      });
    }

    // Prevent partners from changing protected fields.
    const profileData = { ...value };

    delete profileData.franchiseCode;
    delete profileData.kycStatus;
    delete profileData.kycSubmittedAt;
    delete profileData.kycApprovedAt;
    delete profileData.kycRejectedAt;
    delete profileData.kycRejectedReason;
    delete profileData.isActive;
    delete profileData.credits;
    delete profileData.totalCreditsPurchased;
    delete profileData.assignedPackages;
    // Login email can only be changed by an admin (keeps User/Franchise in sync)
    delete profileData.email;

    Object.assign(franchise, profileData);

    // Confirm that PAN details belong to a successful verification.
    const panVerified =
      franchise.panDetails?.success === true &&
      franchise.panDetails?.data?.status?.toLowerCase() === "valid";

    let newlyApproved = false;

    if (panVerified && franchise.kycStatus !== "approved") {
      // Generate the franchise ID only after successful PAN verification.
      if (!franchise.franchiseCode) {
        franchise.franchiseCode = await generateFranchiseCode();
      }

      franchise.kycStatus = "approved";
      franchise.kycApprovedAt = new Date();
      franchise.isActive = true;
      newlyApproved = true;
    } else if (!panVerified && franchise.kycStatus === "pending") {
      franchise.kycStatus = "submitted";
      franchise.kycSubmittedAt = new Date();
    }

    await franchise.save();

    // Send approval email after saving the approval.
    if (newlyApproved) {
      try {
        const user = await User.findById(franchise.userId);

        if (user) {
          await sendFranchiseApprovalEmail(user, franchise);
        } else {
          console.error("Approval email skipped: User not found.");
        }
      } catch (emailError) {
        console.error("Franchise approval email failed:", emailError.message);
      }

      // Send the assigned RM's details on WhatsApp (never blocks the response)
      notifyPartnerRmDetails(franchise._id);
    }

    return res.status(200).json({
      success: true,
      message: newlyApproved
        ? "PAN verified and franchise approved successfully."
        : "Franchise profile updated successfully.",
      franchise,
    });
  } catch (error) {
    console.error("Update franchise profile error:", error);

    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};

const getFranchiseList = async (req, res) => {
  try {
    const showDeleted = req.query.showDeleted === "true";
    const baseFilter = showDeleted
      ? { isDeleted: true }
      : { isDeleted: { $ne: true } };
    const franchises = await Franchise.find({ ...baseFilter, ...franchiseScope(req) })
      .populate(
        "userId",
        "name email phone role subRole isDeleted lastLoginAt credentialsSentAt credentialsSentCount",
      )
      .populate("assignedPackages", "name price creditsIncluded")
      .sort({ createdAt: -1 })
      .lean();

    const Transaction = require("../models/Transaction");
    // One query for every franchise on this page (was one query per franchise)
    const paidTransactions = await Transaction.find({
      franchiseId: { $in: franchises.map((franchise) => franchise._id) },
      status: "paid",
    })
      .populate("packageId")
      .lean();
    const purchasedByFranchise = new Map();
    for (const transaction of paidTransactions) {
      if (!transaction.packageId) continue; // Only valid transactions with package
      const key = String(transaction.franchiseId);
      if (!purchasedByFranchise.has(key)) purchasedByFranchise.set(key, []);
      purchasedByFranchise.get(key).push(transaction.packageId);
    }
    const enhancedFranchises = franchises.map((franchise) => {
        const purchasedPackages = purchasedByFranchise.get(String(franchise._id)) || [];

        const allPackages = {
          assigned: franchise.assignedPackages || [],
          purchased: purchasedPackages,
          all: [...(franchise.assignedPackages || []), ...purchasedPackages],
        };

        return {
          ...franchise,
          allPackages: allPackages,
          packageHistory: franchise.packageHistory || [],
        };
    });

    res.json(enhancedFranchises);
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Get all franchises (admin only)
// Plan filter from ?packageId=: a package id matches partners assigned that plan,
// "none" matches partners with no plan. Anything else adds no condition.
const planFilterFor = (value) => {
  const packageId = String(value || "").trim();
  if (!packageId) return null;
  if (packageId === "none") return { assignedPackages: { $size: 0 } };
  if (require("mongoose").Types.ObjectId.isValid(packageId)) {
    return { assignedPackages: packageId };
  }
  return null;
};

const getAllFranchises = async (req, res) => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 50;
    const search = req.query.search?.trim() || "";
    const kycStatus = req.query.kycStatus?.trim() || "";
    const excludeStatus = req.query.excludeStatus?.trim() || "";
    const skip = (page - 1) * limit;
    const filter = { ...franchiseScope(req) };
    // Deleted handling: ?showDeleted=true → only deleted, ?includeDeleted=true → all, default → exclude deleted
    if (req.query.showDeleted === "true") {
      filter.isDeleted = true;
    } else if (req.query.includeDeleted !== "true") {
      filter.isDeleted = { $ne: true };
    }
    if (search) {
      filter.$or = [
        { businessName: { $regex: escapeRegex(search), $options: "i" } },
        { ownerName: { $regex: escapeRegex(search), $options: "i" } },
        { email: { $regex: escapeRegex(search), $options: "i" } },
        { phone: { $regex: escapeRegex(search), $options: "i" } },
        { franchiseCode: { $regex: escapeRegex(search), $options: "i" } },
      ];
    }
    if (kycStatus) {
      filter.kycStatus = kycStatus;
    } else if (excludeStatus) {
      // "All" on the Active tab: every status except pending
      filter.kycStatus = { $ne: excludeStatus };
    }
    Object.assign(filter, planFilterFor(req.query.packageId) || {});

    const franchises = await Franchise.find(filter)
      .populate(
        "userId",
        "name email phone role subRole isDeleted lastLoginAt credentialsSentAt credentialsSentCount",
      )
      .populate("assignedPackages", "name price creditsIncluded")
      .populate("businessManager", "name staffCode")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await Franchise.countDocuments(filter);

    // Enhance each franchise with purchased packages information
    const Transaction = require("../models/Transaction");
    // One query for every franchise on this page (was one query per franchise)
    const paidTransactions = await Transaction.find({
      franchiseId: { $in: franchises.map((franchise) => franchise._id) },
      status: "paid",
    })
      .populate("packageId")
      .lean();
    const purchasedByFranchise = new Map();
    for (const transaction of paidTransactions) {
      if (!transaction.packageId) continue; // Only valid transactions with package
      const key = String(transaction.franchiseId);
      if (!purchasedByFranchise.has(key)) purchasedByFranchise.set(key, []);
      purchasedByFranchise.get(key).push(transaction.packageId);
    }
    const enhancedFranchises = franchises.map((franchise) => {
        const purchasedPackages = purchasedByFranchise.get(String(franchise._id)) || [];

        // Combine assigned and purchased packages for the response
        const allPackages = {
          assigned: franchise.assignedPackages,
          purchased: purchasedPackages,
          all: [...franchise.assignedPackages, ...purchasedPackages],
        };

        // Return franchise data with both assigned and purchased packages
        return {
          ...franchise,
          allPackages: allPackages,
          packageHistory: franchise.packageHistory || [],
        };
    });
    return res.status(200).json({
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      franchises: enhancedFranchises,
    });
    // res.json(enhancedFranchises);
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Counts for the Franchises page tabs (Active / Pending / Deleted) and the Active tab's status filter.
// "active" matches the Active tab's "All" filter: not deleted, any status except pending.
const getFranchiseCounts = async (req, res) => {
  try {
    const rows = await Franchise.aggregate([
      { $match: franchiseScope(req) },
      {
        $group: {
          _id: { deleted: { $eq: ["$isDeleted", true] }, kycStatus: "$kycStatus" },
          count: { $sum: 1 },
        },
      },
    ]);

    const byStatus = { approved: 0, submitted: 0, rejected: 0 };
    let live = 0;
    let pending = 0;
    let deleted = 0;
    for (const { _id, count } of rows) {
      if (_id.deleted) {
        deleted += count;
        continue;
      }
      live += count;
      if (_id.kycStatus === "pending") pending += count;
      else if (_id.kycStatus in byStatus) byStatus[_id.kycStatus] += count;
    }

    res.json({ active: live - pending, pending, deleted, byStatus });
  } catch (error) {
    console.error("Franchise counts error:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Get franchise by ID (admin only)
const getFranchiseById = async (req, res) => {
  try {
    const franchise = await Franchise.findById(req.params.id)
      .populate("userId", "name email phone")
      .populate("assignedPackages", "name price creditsIncluded");

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    if (!(await ownsFranchise(req, franchise._id))) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    // Get purchased packages from transactions
    const Transaction = require("../models/Transaction");
    const Package = require("../models/Package");

    const transactions = await Transaction.find({
      franchiseId: req.params.id,
      status: "paid",
    }).populate("packageId");

    const purchasedPackages = transactions
      .filter((transaction) => transaction.packageId) // Only valid transactions with package
      .map((transaction) => transaction.packageId);

    // Combine assigned and purchased packages for the response
    const allPackages = {
      assigned: franchise.assignedPackages,
      purchased: purchasedPackages,
      all: [...franchise.assignedPackages, ...purchasedPackages],
    };

    // Include package history in the response
    const responseData = {
      ...franchise.toObject(),
      allPackages: allPackages,
      packageHistory: franchise.packageHistory || [],
    };

    res.json(responseData);
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Update franchise (admin only)
const updateFranchise = async (req, res) => {
  try {
    // Validate request body
    const { error } = franchiseProfileSchema.validate(req.body);
    if (error) {
      return res.status(400).json({
        message: "Validation error",
        details: error.details[0].message,
      });
    }

    const franchise = await Franchise.findById(req.params.id);
    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    // Managers may only edit their own partners, and the owner is changed
    // through the reassign endpoint, never through a profile update
    if (!(await ownsFranchise(req, franchise._id))) {
      return res.status(404).json({ message: "Franchise not found" });
    }
    delete req.body.businessManager;

    // Check if assignedPackages are being updated
    if (req.body.assignedPackages && Array.isArray(req.body.assignedPackages)) {
      // Calculate credits from assigned packages
      const packageIds = req.body.assignedPackages.filter((id) => id !== null);
      if (packageIds.length > 0) {
        const packages = await Package.find({ _id: { $in: packageIds } });
        let totalCredits = 0;
        packages.forEach((pkg) => {
          totalCredits += pkg.creditsIncluded || 0;
        });

        // Update the credits in the request body
        req.body.credits = totalCredits;
        req.body.totalCreditsPurchased = totalCredits;
        // Preserve totalCreditsPurchased - it should only increase when packages are purchased, not assigned
      } else {
        // If no packages assigned, set credits to 0
        req.body.credits = 0;
      }
    }

    // Email changes go through PUT /api/admin/franchises/:id/email so the
    // login email (User.email) stays in sync
    delete req.body.email;

    // Update franchise with all fields including credits if applicable
    Object.assign(franchise, req.body);
    await franchise.save();

    // Populate references for response
    await franchise.populate("userId", "name email phone");
    await franchise.populate("assignedPackages", "name price creditsIncluded");

    res.json({
      message: "Franchise updated successfully",
      franchise,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Deactivate franchise (admin only)
const deactivateFranchise = async (req, res) => {
  try {
    const existing = await Franchise.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ message: "Franchise not found" });
    }
    if (existing.isDeleted) {
      return res.status(400).json({ message: "Franchise is deleted" });
    }
    const franchise = await Franchise.findByIdAndUpdate(
      req.params.id,
      { isActive: false },
      { new: true },
    ).populate("userId", "name email phone");

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    // Also deactivate user
    await User.findByIdAndUpdate(franchise.userId, { isActive: false });

    res.json({
      message: "Franchise deactivated successfully",
      franchise,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Activate franchise (admin only)
const activateFranchise = async (req, res) => {
  try {
    const existing = await Franchise.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ message: "Franchise not found" });
    }
    if (existing.isDeleted) {
      return res.status(400).json({ message: "Franchise is deleted. Restore it first." });
    }
    const franchise = await Franchise.findByIdAndUpdate(
      req.params.id,
      { isActive: true },
      { new: true },
    ).populate("userId", "name email phone");

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    // Also activate user
    await User.findByIdAndUpdate(franchise.userId, { isActive: true });

    res.json({
      message: "Franchise activated successfully",
      franchise,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Generate certificate data for franchise
const generateCertificate = async (req, res) => {
  try {
    const franchise = await Franchise.findOne({ userId: req.user.id }).populate(
      "userId",
      "name email phone",
    );

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    // Generate certificate data
    // Use certificateName if set, otherwise fallback to businessName
    const certificateName = franchise.certificateName || franchise.businessName;

    const certificateData = {
      franchiseName: certificateName,
      ownerName: franchise.ownerName,
      email: franchise.email,
      certificateId: `CD-${franchise._id
        .toString()
        .substring(0, 8)
        .toUpperCase()}`,
      date: new Date().toLocaleDateString("en-IN"),
      isValid: franchise.isActive,
    };

    res.json(certificateData);
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Request certificate name update
const requestCertificateNameUpdate = async (req, res) => {
  try {
    const { requestedName } = req.body;

    // Validate input
    if (!requestedName || requestedName.trim().length === 0) {
      return res.status(400).json({ message: "Certificate name is required" });
    }

    // Find franchise
    const franchise = await Franchise.findOne({ userId: req.user.id });

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    // Update the requested name field (we'll add this to the model)
    franchise.certificateName = requestedName.trim();
    await franchise.save();

    res.json({
      message: "Certificate name updated successfully",
      certificateName: franchise.certificateName,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Get PAN comprehensive details
const getPanDetails = async (req, res) => {
  try {
    const franchise = await Franchise.findOne({ userId: req.user.id });

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    res.json({
      panNumber: franchise.panNumber || "",
      panDetails: franchise.panDetails || null,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Update PAN details
const updatePanDetails = async (req, res) => {
  try {
    // Validate request body
    const { error } = panDetailsSchema.validate(req.body);
    if (error) {
      return res.status(400).json({
        message: "Validation error",
        details: error.details[0].message,
      });
    }

    const { panNumber } = req.body;

    const franchise = await Franchise.findOne({ userId: req.user.id });

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    franchise.panNumber = panNumber.toUpperCase();
    await franchise.save();

    res.json({
      message: "PAN number updated successfully",
      panNumber: franchise.panNumber,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Fetch PAN comprehensive details from Surepass
const fetchPanComprehensive = async (req, res) => {
  try {
    const { panNumber } = req.body;

    // Validate PAN format
    const panRegex = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;
    if (!panNumber || !panRegex.test(panNumber)) {
      return res.status(400).json({
        message:
          "Invalid PAN number format. Please enter a valid PAN number (e.g., ABCDE1234F)",
      });
    }

    const franchise = await Franchise.findOne({ userId: req.user.id });

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    // Surepass PAN comprehensive; the key comes from the Setting table, falling back to env
    const { getSurepassApiKeyValue } = require("./creditController");
    const apiKey = await getSurepassApiKeyValue();
    if (!apiKey) {
      return res.status(500).json({
        message: "Surepass API key is not configured",
      });
    }

    const body = await fetchSurepassPan(panNumber.toUpperCase(), apiKey);
    const panDetails = toPanDetails(body);

    // Same success/invalid semantics as before: only a verified PAN is saved and can approve KYC
    if (!panDetails.success) {
      return res.status(400).json({
        message: "PAN verification failed",
        error: panDetails.message,
      });
    }

    // Update franchise with PAN details
    franchise.panNumber = panNumber.toUpperCase();
    franchise.panDetails = panDetails;
    await franchise.save();

    res.json({
      message: "PAN details fetched successfully",
      panDetails,
    });
  } catch (error) {
    console.error("PAN verification error:", error.message);
    if (error.response) {
      return res.status(error.response.status === 400 ? 400 : 502).json({
        message: "Failed to fetch PAN details",
        error: error.response.data?.message || "PAN verification provider error",
      });
    }
    res.status(500).json({
      message: "An error occurred while fetching PAN details",
      error: error.message,
    });
  }
};

// Get bank details
const getBankDetails = async (req, res) => {
  try {
    const franchise = await Franchise.findOne({ userId: req.user.id });

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    res.json({
      bankAccountNumber: franchise.bankAccountNumber || "",
      bankIfscCode: franchise.bankIfscCode || "",
      bankDetails: franchise.bankDetails || null,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Update bank details
const updateBankDetails = async (req, res) => {
  try {
    // Validate request body
    const { error } = bankDetailsSchema.validate(req.body);
    if (error) {
      return res.status(400).json({
        message: "Validation error",
        details: error.details[0].message,
      });
    }

    const { bankAccountNumber, bankIfscCode } = req.body;

    const franchise = await Franchise.findOne({ userId: req.user.id });

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    franchise.bankAccountNumber = bankAccountNumber;
    franchise.bankIfscCode = bankIfscCode.toUpperCase();
    await franchise.save();

    res.json({
      message: "Bank details updated successfully",
      bankAccountNumber: franchise.bankAccountNumber,
      bankIfscCode: franchise.bankIfscCode,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

// Fetch bank verification details from Surepass
const fetchBankVerification = async (req, res) => {
  try {
    const { bankAccountNumber, bankIfscCode } = req.body;

    if (!bankAccountNumber || !bankIfscCode) {
      return res
        .status(400)
        .json({ message: "Bank account number and IFSC code are required" });
    }

    // Validate bank account number (should be numeric and 9-18 digits)
    if (!/^\d{9,18}$/.test(bankAccountNumber)) {
      return res.status(400).json({
        message:
          "Invalid bank account number. Please enter a valid account number (9-18 digits)",
      });
    }

    // Validate IFSC code format
    const ifscRegex = /^[A-Z]{4}0[A-Z0-9]{6}$/;
    if (!ifscRegex.test(bankIfscCode)) {
      return res.status(400).json({
        message:
          "Invalid IFSC code format. Please enter a valid IFSC code (e.g., SBIN0002499)",
      });
    }

    const franchise = await Franchise.findOne({ userId: req.user.id });

    if (!franchise) {
      return res.status(404).json({ message: "Franchise not found" });
    }

    // Get Surepass API key from credit controller
    const { getSurepassApiKeyValue } = require("./creditController");
    const apiKey = await getSurepassApiKeyValue();

    if (!apiKey) {
      return res
        .status(500)
        .json({ message: "Surepass API key not configured" });
    }

    // Import the Surepass API client
    const surepassClient = require("../utils/surepassApiClient");

    // Call Surepass bank verification API with correct parameters using rate-limited client
    const response = await surepassClient.makeBankVerificationRequest(
      apiKey,
      "https://kyc-api.surepass.io/api/v1/bank-verification",
      {
        id_number: bankAccountNumber,
        ifsc: bankIfscCode.toUpperCase(),
        ifsc_details: true,
      },
    );

    // Check if the API response indicates success
    if (!response.data.success) {
      return res.status(400).json({
        message: "Bank verification failed",
        error:
          response.data.message ||
          "Invalid bank details or verification failed",
      });
    }

    // Update franchise with bank details
    franchise.bankAccountNumber = bankAccountNumber;
    franchise.bankIfscCode = bankIfscCode.toUpperCase();
    franchise.bankDetails = response.data;
    await franchise.save();

    res.json({
      message: "Bank details verified successfully",
      bankDetails: response.data,
    });
  } catch (error) {
    console.error("Surepass bank verification error:", error.message);
    if (error.response) {
      // Handle Surepass API errors specifically
      if (error.response.status === 400) {
        return res.status(400).json({
          message: "Invalid bank details or verification failed",
          error:
            error.response.data.message ||
            "Please check the bank details and try again",
        });
      }
      if (error.response.status === 404) {
        return res.status(404).json({
          message: "Bank details not found",
          error:
            error.response.data.message ||
            "Please check the bank details and try again",
        });
      }
      return res.status(error.response.status).json({
        message: "Failed to verify bank details",
        error: error.response.data,
      });
    }
    res.status(500).json({
      message: "An error occurred while verifying bank details",
      error: error.message,
    });
  }
};
// Admin-only: give every partner without a Business Manager a turn in the rotation
const assignUnassignedBusinessManagers = async (req, res) => {
  try {
    const result = await assignUnassignedFranchises();
    if (result.error) {
      return res.status(400).json({ success: false, message: result.error });
    }
    res.json({
      success: true,
      message: `Assigned ${result.assigned} partner(s)`,
      data: result,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Admin-only: move a franchise to another Business Manager (null = unassign)
const reassignFranchiseManager = async (req, res) => {
  try {
    const managerId = req.body.businessManagerId || null;
    const businessManager = await resolveBusinessManagerId(req, managerId);
    if (managerId && !businessManager) {
      return res.status(400).json({
        success: false,
        message: "Choose an active Business Manager",
      });
    }

    const franchise = await Franchise.findByIdAndUpdate(
      req.params.id,
      { $set: { businessManager } },
      { new: true },
    ).populate("businessManager", "name staffCode");
    if (!franchise) {
      return res.status(404).json({ success: false, message: "Franchise not found" });
    }

    // Send the new RM's details to an already-approved partner (no-op if unassigned or already sent)
    notifyPartnerRmDetails(franchise._id);

    res.json({
      success: true,
      message: businessManager ? "Business Manager updated" : "Franchise unassigned",
      data: franchise,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Admin-only: freeze or release a partner's bureau and AI credits (balances are not changed)
const setCreditHold = async (req, res) => {
  try {
    const hold = Boolean(req.body.hold);
    const franchise = await Franchise.findByIdAndUpdate(
      req.params.id,
      { $set: { creditHold: hold, creditHoldAt: hold ? new Date() : null } },
      { new: true },
    ).select("businessName franchiseCode credits creditHold creditHoldAt");
    if (!franchise) {
      return res.status(404).json({ success: false, message: "Franchise not found" });
    }

    res.json({
      success: true,
      message: hold ? "Credits put on hold" : "Credit hold released",
      data: franchise,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Admin / Business Manager: blacklist a partner (blocks login and every API call) or lift it.
// A reason is required to blacklist. Business Managers can only act on their own partners.
const setBlacklist = async (req, res) => {
  try {
    const isFullAdmin = !req.user.staffRole;
    if (!isFullAdmin && !req.user.scopedToOwnFranchises) {
      return res
        .status(403)
        .json({ success: false, message: "Only Admin or Business Managers can blacklist partners" });
    }
    if (!(await ownsFranchise(req, req.params.id))) {
      return res.status(404).json({ success: false, message: "Franchise not found" });
    }

    const blacklisted = Boolean(req.body.blacklisted);
    const reason = String(req.body.reason || "").trim();
    if (blacklisted && !reason) {
      return res.status(400).json({ success: false, message: "Please enter a reason for blacklisting" });
    }
    if (reason.length > 500) {
      return res.status(400).json({ success: false, message: "Reason must be 500 characters or fewer" });
    }

    const franchise = await Franchise.findOneAndUpdate(
      { _id: req.params.id, isDeleted: { $ne: true } },
      {
        $set: blacklisted
          ? {
              isBlacklisted: true,
              blacklistReason: reason,
              blacklistedAt: new Date(),
              blacklistedBy: req.user._id,
            }
          : { isBlacklisted: false, blacklistReason: "", blacklistedAt: null, blacklistedBy: null },
      },
      { new: true },
    ).select("businessName franchiseCode isBlacklisted blacklistReason blacklistedAt blacklistedBy");
    if (!franchise) {
      return res.status(404).json({ success: false, message: "Franchise not found" });
    }

    res.json({
      success: true,
      message: blacklisted ? "Partner blacklisted" : "Partner removed from blacklist",
      data: franchise,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const getAllFranchisesList = async (req, res) => {
  try {
    // Used by the Business MIS franchise picker: needs code/contact for search and the
    // address for auto-fill. Deleted franchises are excluded so they can't be picked.
    const franchises = await Franchise.find(
      { ...franchiseScope(req), isDeleted: { $ne: true } },
      "_id businessName ownerName franchiseCode email phone panNumber address",
    );
    res.status(200).json({
      success: true,
      data: franchises,
    });
  } catch (error) {
    res.status(200).json({
      success: false,
      message: error.message,
    });
  }
};

/**
 * Export all matching franchises as a streamed CSV file.
 * Respects the same `search` and `kycStatus` query params as the paginated list,
 * but skips pagination so ALL matching records are exported.
 * Uses a Mongoose cursor + chunked writes to avoid loading everything into memory.
 */
const exportFranchisesCSV = async (req, res) => {
  try {
    const search = req.query.search?.trim() || "";
    const kycStatus = req.query.kycStatus?.trim() || "";
    const excludeStatus = req.query.excludeStatus?.trim() || "";

    // Build the same filter used by getAllFranchises
    const filter = { ...franchiseScope(req) };
    if (req.query.showDeleted === "true") {
      filter.isDeleted = true;
    } else if (req.query.includeDeleted !== "true") {
      filter.isDeleted = { $ne: true };
    }
    if (search) {
      filter.$or = [
        { businessName: { $regex: escapeRegex(search), $options: "i" } },
        { ownerName: { $regex: escapeRegex(search), $options: "i" } },
        { email: { $regex: escapeRegex(search), $options: "i" } },
        { phone: { $regex: escapeRegex(search), $options: "i" } },
        { franchiseCode: { $regex: escapeRegex(search), $options: "i" } },
      ];
    }
    if (kycStatus) {
      filter.kycStatus = kycStatus;
    } else if (excludeStatus) {
      filter.kycStatus = { $ne: excludeStatus };
    }
    Object.assign(filter, planFilterFor(req.query.packageId) || {});

    // Set streaming CSV response headers
    const timestamp = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="franchise_export_${timestamp}.csv"`,
    );
    // Flush headers immediately so the browser starts the download
    res.flushHeaders?.();

    // CSV header row
    const csvHeaders = [
      "Franchise ID",
      "Business Name",
      "Owner Name",
      "Email",
      "Phone",
      "KYC Status",
      "Status",
      "Credits",
      "Total Credits Purchased",
      "PAN Number",
      "Bank Account Number",
      "IFSC Code",
      "Certificate Name",
      "Street",
      "City",
      "State",
      "Pincode",
      "Country",
      "Created Date",
    ];

    const escapeField = (value) => {
      const str = String(value ?? "");
      // Wrap in quotes, doubling any internal quotes
      return `"${str.replace(/"/g, '""')}"`;
    };

    const formatDate = (date) => {
      if (!date) return "";
      return new Date(date).toLocaleDateString("en-IN");
    };

    // Write the header row
    res.write(csvHeaders.map(escapeField).join(",") + "\n");

    // Stream records in batches of 100 to avoid memory spikes on large datasets
    const BATCH_SIZE = 100;
    let skip = 0;
    let hasMore = true;

    while (hasMore) {
      const batch = await Franchise.find(filter)
        .populate("userId", "name email phone")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(BATCH_SIZE)
        .lean();

      if (batch.length === 0) {
        hasMore = false;
        break;
      }

      for (const f of batch) {
        const row = [
          f.franchiseCode || "",
          f.businessName || "",
          f.ownerName || "",
          f.email || "",
          f.phone || "",
          f.kycStatus || "",
          f.isActive ? "Active" : "Inactive",
          f.credits ?? 0,
          f.totalCreditsPurchased ?? 0,
          f.panNumber || "",
          f.bankAccountNumber || "",
          f.bankIfscCode || "",
          f.certificateName || "",
          f.address?.street || "",
          f.address?.city || "",
          f.address?.state || "",
          f.address?.pincode || "",
          f.address?.country || "",
          formatDate(f.createdAt),
        ];
        res.write(row.map(escapeField).join(",") + "\n");
      }

      skip += batch.length;
      // If we got fewer than the batch size, we've reached the end
      if (batch.length < BATCH_SIZE) {
        hasMore = false;
      }
    }

    res.end();
  } catch (error) {
    console.error("CSV export error:", error);
    // If headers haven't been flushed yet, send a proper error response
    if (!res.headersSent) {
      return res.status(500).json({
        message: "Failed to export CSV",
        error: error.message,
      });
    }
    // Otherwise just end the stream (partial CSV is better than a hanging connection)
    res.end();
  }
};
module.exports = {
  getFranchiseProfile,
  updateFranchiseProfile,
  getAllFranchises,
  getFranchiseCounts,
  getFranchiseList,
  getFranchiseById,
  updateFranchise,
  deactivateFranchise,
  activateFranchise,
  generateCertificate,
  requestCertificateNameUpdate,
  // PAN and Bank verification functions
  getPanDetails,
  updatePanDetails,
  fetchPanComprehensive,
  getBankDetails,
  updateBankDetails,
  fetchBankVerification,
  getAllFranchisesList,
  getSingleFranchise,
  exportFranchisesCSV,
  reassignFranchiseManager,
  assignUnassignedBusinessManagers,
  setCreditHold,
  setBlacklist,
};

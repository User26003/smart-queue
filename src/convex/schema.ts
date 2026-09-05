import { authTables } from "@convex-dev/auth/server";
import { defineSchema, defineTable } from "convex/server";
import { Infer, v } from "convex/values";

// default user roles. can add / remove based on the project as needed
export const ROLES = {
  ADMIN: "admin",
  USER: "user",
  MEMBER: "member",
  STAFF: "staff",
} as const;

export const roleValidator = v.union(
  v.literal(ROLES.ADMIN),
  v.literal(ROLES.USER),
  v.literal(ROLES.MEMBER),
  v.literal(ROLES.STAFF),
);
export type Role = Infer<typeof roleValidator>;

const schema = defineSchema(
  {
    // default auth tables using convex auth.
    ...authTables, // do not remove or modify

    // the users table is the default users table that is brought in by the authTables
    users: defineTable({
      name: v.optional(v.string()), // name of the user. do not remove
      image: v.optional(v.string()), // image of the user. do not remove
      email: v.optional(v.string()), // email of the user. do not remove
      emailVerificationTime: v.optional(v.number()), // email verification time. do not remove
      isAnonymous: v.optional(v.boolean()), // is the user anonymous. do not remove

      role: v.optional(roleValidator), // role of the user. do not remove
    }).index("email", ["email"]), // index for the email. do not remove or modify

    // ---- Queue domain tables ----

    hospitals: defineTable({
      name: v.string(),
      shortCode: v.string(),
      city: v.string(),
      address: v.optional(v.string()),
      active: v.boolean(),
      currentServeIndex: v.number(),
      lastServeAt: v.optional(v.number()),
      createdAt: v.number(),
    })
      .index("by_active", ["active"])
      .index("by_shortCode", ["shortCode"]),

    patients: defineTable({
      phone: v.string(),
      displayName: v.optional(v.string()),
      hospitalId: v.id("hospitals"),
      createdAt: v.number(),
    })
      .index("by_phone_hospital", ["phone", "hospitalId"])
      .index("by_hospital", ["hospitalId"]),

    tickets: defineTable({
      patientId: v.id("patients"),
      hospitalId: v.id("hospitals"),
      number: v.number(),
      type: v.union(v.literal("consulte"), v.literal("urgence"), v.literal("specialite")),
      status: v.union(
        v.literal("waiting"),
        v.literal("called"),
        v.literal("present"),
        v.literal("served"),
        v.literal("noShow"),
      ),
      createdAt: v.number(),
      etaAt: v.optional(v.number()),
      calledAt: v.optional(v.number()),
      presentAt: v.optional(v.number()),
      servedAt: v.optional(v.number()),
      servedBy: v.optional(v.string()),
    })
      .index("by_hospital_status", ["hospitalId", "status"])
      .index("by_hospital_number", ["hospitalId", "number"])
      .index("by_patient", ["patientId"]),

    notifications: defineTable({
      ticketId: v.id("tickets"),
      patientId: v.id("patients"),
      kind: v.union(
        v.literal("eta"),
        v.literal("presentIn30"),
        v.literal("called"),
        v.literal("served"),
      ),
      message: v.string(),
      deliveredAt: v.number(),
      channel: v.union(v.literal("sms"), v.literal("ussd"), v.literal("inApp")),
    })
      .index("by_patient", ["patientId"])
      .index("by_ticket", ["ticketId"]),

    dailyStats: defineTable({
      hospitalId: v.id("hospitals"),
      date: v.number(),
      totalIssued: v.number(),
      totalServed: v.number(),
      avgWaitMinutes: v.optional(v.number()),
      urgentShare: v.optional(v.number()),
    })
      .index("by_hospital_date", ["hospitalId", "date"]),
  },
  {
    schemaValidation: false,
  },
);

export default schema;

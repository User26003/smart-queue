import { getAuthUserId } from "@convex-dev/auth/server";
import {
  mutation,
  query,
  QueryCtx,
  type QueryInitializer,
} from "./_generated/server";
import { v } from "convex/values";
import { ROLES } from "./schema";
import type {
  Hospital,
  Patient,
  Ticket,
  Notification,
  DailyStat,
} from "./_generated/dataModel";
import type { Id } from "./_generated/dataModel";

/**
 * Queue domain helpers.
 *
 * Design notes (Benin public hospital context):
 * - Tickets are issued per hospital. "Number" is a sequential ticket-number
 *   that is globally sequential for MVP simplicity.
 * - SMS/USSD is modeled in-app for the MVP: the patient gets a ticket + ETA
 *   and confirms presence in-app. Real SMS gateways can be wired later through
 *   an action.
 * - Staff mutations are protected by role in the frontend via RequireAuth;
 *   in a production app you would also gate these server-side.
 */

const nowMs = () => Date.now();

const waitTimeEstimator = (
  waitingCount: number,
  urgentShare: number,
  meanSlotMinutes: number = 6,
): number => {
  const effectiveCount = Math.max(0, waitingCount - 1);
  const urgentPenalty = urgentShare * effectiveCount * 0.4;
  const minutes = (effectiveCount * meanSlotMinutes) - urgentPenalty;
  return Math.max(5, Math.round(minutes));
};

export const hoursSince = (timestampMs: number, refMs: number): number => {
  return (refMs - timestampMs) / 1000 / 60 / 60;
};

export const dateKey = (ms: number): number => {
  const d = new Date(ms);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
};

// ---------- Hospitals ----------

export const getActiveHospitals = query({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query<Hospital>("hospitals", (h) => h.active)
      .collect();
    return rows;
  },
});

// ---------- Tickets ----------

export const listWaitingTickets = query({
  args: {},
  handler: async (ctx) => {
    const tickets = await ctx.db
      .query<Ticket>("tickets", (t) => t.status === "waiting")
      .collect();
    tickets.sort((a, b) => a.createdAt - b.createdAt);
    return tickets;
  },
});

export const listHospitalWaitingTickets = query({
  args: { hospitalId: v.id("hospitals") },
  handler: async (ctx, args) => {
    const tickets: Ticket[] = await ctx.db
      .query<Ticket>(
        "tickets",
        (t) =>
          t.hospitalId === args.hospitalId && t.status === "waiting",
      )
      .collect();
    tickets.sort((a, b) => a.createdAt - b.createdAt);
    return tickets;
  },
});

export const listRecentTickets = query({
  args: {
    hospitalId: v.id("hospitals"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 20;
    const tickets: Ticket[] = await ctx.db
      .query<Ticket>("tickets", (t) => t.hospitalId === args.hospitalId)
      .collect();
    tickets.sort((a, b) => b.createdAt - a.createdAt);
    return tickets.slice(0, limit);
  },
});

export const getTicket = query({
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, args) => {
    const ticket = await ctx.db.get(args.ticketId);
    if (!ticket) return null;
    const patient = await ctx.db.get(ticket.patientId);
    return { ...ticket, patient };
  },
});

// ---------- Notifications ----------

export const listPatientNotifications = query({
  args: { patientId: v.id("patients") },
  handler: async (ctx, args) => {
    const rows: Notification[] = await ctx.db
      .query<Notification>(
        "notifications",
        (n) => n.patientId === args.patientId,
      )
      .collect();
    const sorted = await rows;
    sorted.sort((a, b) => a.deliveredAt - b.deliveredAt);
    return sorted.reverse();
  },
});

// ---------- Stats ----------

export const listDailyStats = query({
  args: { hospitalId: v.id("hospitals") },
  handler: async (ctx, args) => {
    const rows: DailyStat[] = await ctx.db
      .query<DailyStat>(
        "dailyStats",
        (s) => s.hospitalId === args.hospitalId,
      )
      .collect();
    const sorted = await rows;
    sorted.sort((a, b) => a.date - b.date);
    return sorted;
  },
});

// ---------- Mutations ----------

export const ensurePatient = mutation({
  args: {
    phone: v.string(),
    hospitalId: v.id("hospitals"),
    displayName: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { phone, hospitalId, displayName } = args;

    const existing: Patient | null = await ctx.db
      .query<Patient>(
        "patients",
        (p) => p.phone === phone && p.hospitalId === hospitalId,
      )
      .first();

    if (existing) {
      if (displayName && !existing.displayName) {
        await ctx.db.patch(existing._id, { displayName });
      }
      return existing;
    }

    const patient = await ctx.db.insert("patients", {
      phone,
      hospitalId,
      displayName: displayName ?? "",
      createdAt: nowMs(),
    });

    return patient;
  },
});

export const issueTicket = mutation({
  args: {
    patientId: v.id("patients"),
    hospitalId: v.id("hospitals"),
    type: v.union(
      v.literal("consulte"),
      v.literal("urgence"),
      v.literal("specialite"),
    ),
  },
  handler: async (ctx, args) => {
    const { patientId, hospitalId, type } = args;

    const waiting: Ticket[] = await ctx.db
      .query<Ticket>(
        "tickets",
        (t) =>
          t.hospitalId === hospitalId && t.status === "waiting",
      )
      .collect();

    const urgentShare =
      waiting.filter((t) => t.type === "urgence").length /
      Math.max(1, waiting.length);
    const etaMinutes = waitTimeEstimator(waiting.length, urgentShare);

    const hospital = await ctx.db.get(hospitalId);
    if (!hospital) throw new Error("Hospital not found");

    const number = hospital.currentServeIndex + 1 + waiting.length;

    const ticket = await ctx.db.insert("tickets", {
      patientId,
      hospitalId,
      number,
      type,
      status: "waiting",
      createdAt: nowMs(),
      etaAt: nowMs() + etaMinutes * 60 * 1000,
    });

    await ctx.db.patch(hospitalId, {
      currentServeIndex: hospital.currentServeIndex + 1,
    });

    await ctx.db.insert("notifications", {
      ticketId: ticket,
      patientId,
      kind: "eta",
      message: `Ticket ${number} (${type}). Temps d'attente estimé: ~${etaMinutes} min.`,
      deliveredAt: nowMs(),
      channel: "inApp",
    });

    return {
      ticket,
      position: waiting.length + 1,
      etaMinutes,
    };
  },
});

export const callNext = mutation({
  args: {
    hospitalId: v.id("hospitals"),
    servedBy: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { hospitalId, servedBy } = args;

    const waiting: Ticket[] = await ctx.db
      .query<Ticket>(
        "tickets",
        (t) =>
          t.hospitalId === hospitalId && t.status === "waiting",
      )
      .collect();
    waiting.sort((a, b) => a.createdAt - b.createdAt);

    if (waiting.length === 0) {
      return { called: null };
    }

    const urgent = waiting.filter((t) => t.type === "urgence");
    const chosen = urgent.length > 0 ? urgent[0] : waiting[0];

    await ctx.db.patch(chosen._id, {
      status: "called",
      calledAt: nowMs(),
    });

    await ctx.db.insert("notifications", {
      ticketId: chosen._id,
      patientId: chosen.patientId,
      kind: "called",
      message: `C'est votre tour. Ticket ${chosen.number}. Présentez-vous au guichet.`,
      deliveredAt: nowMs(),
      channel: "inApp",
    });

    await ctx.db.patch(hospitalId, {
      lastServeAt: nowMs(),
    });

    return { called: chosen._id };
  },
});

export const markPresent = mutation({
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, args) => {
    const ticket = await ctx.db.get(args.ticketId);
    if (!ticket) throw new Error("Ticket not found");
    if (ticket.status !== "called" && ticket.status !== "waiting") {
      throw new Error("Ticket is not waiting or called");
    }

    await ctx.db.patch(args.ticketId, {
      status: "present",
      presentAt: nowMs(),
    });

    await ctx.db.insert("notifications", {
      ticketId: args.ticketId,
      patientId: ticket.patientId,
      kind: "presentIn30",
      message: "Present. Votre consultation commencera sous peu.",
      deliveredAt: nowMs(),
      channel: "inApp",
    });

    return { ticket: args.ticketId };
  },
});

export const markServed = mutation({
  args: {
    ticketId: v.id("tickets"),
    servedBy: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const ticket = await ctx.db.get(args.ticketId);
    if (!ticket) throw new Error("Ticket not found");
    if (ticket.status !== "present" && ticket.status !== "called") {
      throw new Error("Ticket must be present or called before serving");
    }

    const waitMinutes =
      ticket.presentAt
        ? (ticket.presentAt - ticket.createdAt) / 1000 / 60
        : ticket.calledAt
          ? (ticket.calledAt - ticket.createdAt) / 1000 / 60
          : 0;

    await ctx.db.patch(args.ticketId, {
      status: "served",
      servedAt: nowMs(),
      servedBy: args.servedBy ?? "",
    });

    await ctx.db.insert("notifications", {
      ticketId: args.ticketId,
      patientId: ticket.patientId,
      kind: "served",
      message: `Ticket ${ticket.number}: consultation terminée.`,
      deliveredAt: nowMs(),
      channel: "inApp",
    });

    const day = dateKey(ticket.createdAt);
    const existing: DailyStat | null = await ctx.db
      .query<DailyStat>(
        "dailyStats",
        (s) => s.hospitalId === ticket.hospitalId && s.date === day,
      )
      .first();

    if (existing) {
      const urgentShare = ticket.type === "urgence" ? 1 : 0;
      await ctx.db.patch(existing._id, {
        totalIssued: existing.totalIssued + 0,
        totalServed: existing.totalServed + 1,
        avgWaitMinutes:
          existing.avgWaitMinutes
            ? (existing.avgWaitMinutes + waitMinutes) / 2
            : waitMinutes,
        urgentShare: (existing.urgentShare ?? 0) + urgentShare,
      });
    } else {
      await ctx.db.insert("dailyStats", {
        hospitalId: ticket.hospitalId,
        date: day,
        totalIssued: 0,
        totalServed: 1,
        avgWaitMinutes: waitMinutes,
        urgentShare: ticket.type === "urgence" ? 1 : 0,
      });
    }

    return { ticket: args.ticketId };
  },
});

export const confirmPresence = mutation({
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, args) => {
    const ticket = await ctx.db.get(args.ticketId);
    if (!ticket) throw new Error("Ticket not found");
    if (ticket.status !== "waiting" && ticket.status !== "called") {
      throw new Error("Ticket is no longer waiting/called");
    }

    await ctx.db.patch(args.ticketId, {
      status: "present",
      presentAt: nowMs(),
    });

    await ctx.db.insert("notifications", {
      ticketId: args.ticketId,
      patientId: ticket.patientId,
      kind: "presentIn30",
      message: "Présent dans la file. Votre tour arrive sous peu.",
      deliveredAt: nowMs(),
      channel: "inApp",
    });

    return { ticket: args.ticketId };
  },
});

export const markNoShow = mutation({
  args: { ticketId: v.id("tickets") },
  handler: async (ctx, args) => {
    const ticket = await ctx.db.get(args.ticketId);
    if (!ticket) throw new Error("Ticket not found");

    await ctx.db.patch(args.ticketId, {
      status: "noShow",
    });

    return { ticket: args.ticketId };
  },
});

export const seedDefaultHospitals = mutation({
  args: {},
  handler: async (ctx) => {
    const existing: Hospital | null = await ctx.db
      .query<Hospital>("hospitals", (h) => h.active)
      .first();

    if (existing) return;

    const hospitals: Hospital[] = [
      {
        name: "CNHU de Cotonou",
        shortCode: "CNHU",
        city: "Cotonou",
        address: "Cotonou, Bénin",
        active: true,
        currentServeIndex: 0,
        lastServeAt: 0,
        createdAt: nowMs(),
      },
      {
        name: "CHU-MEL",
        shortCode: "CHU-MEL",
        city: "Cotonou",
        address: "Cotonou, Bénin",
        active: true,
        currentServeIndex: 0,
        lastServeAt: 0,
        createdAt: nowMs(),
      },
      {
        name: "Hôpital de zone — Lokossa",
        shortCode: "LOKO",
        city: "Lokossa",
        address: "Lokossa, Bénin",
        active: true,
        currentServeIndex: 0,
        lastServeAt: 0,
        createdAt: nowMs(),
      },
      {
        name: "Hôpital de zone — Parakou",
        shortCode: "PARA",
        city: "Parakou",
        address: "Parakou, Bénin",
        active: true,
        currentServeIndex: 0,
        lastServeAt: 0,
        createdAt: nowMs(),
      },
      {
        name: "Hôpital de zone — Djougou",
        shortCode: "DJOU",
        city: "Djougou",
        address: "Djougou, Bénin",
        active: true,
        currentServeIndex: 0,
        lastServeAt: 0,
        createdAt: nowMs(),
      },
    ];

    for (const h of hospitals) {
      await ctx.db.insert("hospitals", h);
    }
  },
});

// ---------- Exported queue object ----------

export const queue = {
  ensurePatient,
  issueTicket,
  callNext,
  markPresent,
  markServed,
  confirmPresence,
  markNoShow,
  seedDefaultHospitals,
};

// ---------- Queries (exported for convenience) ----------

export const queueQuery = {
  getHospital: query({
    args: { hospitalId: v.id("hospitals") },
    handler: async (ctx, args) => {
      return await ctx.db.get(args.hospitalId);
    },
  }),
  getWaitingCount: query({
    args: { hospitalId: v.id("hospitals") },
    handler: async (ctx, args) => {
      const waiting: Ticket[] = await ctx.db
        .query<Ticket>(
          "tickets",
          (t) =>
            t.hospitalId === args.hospitalId && t.status === "waiting",
        )
        .collect();
      return waiting.length;
    },
  }),
  getHospitalEta: query({
    args: { hospitalId: v.id("hospitals") },
    handler: async (ctx, args) => {
      const waiting: Ticket[] = await ctx.db
        .query<Ticket>(
          "tickets",
          (t) =>
            t.hospitalId === args.hospitalId && t.status === "waiting",
        )
        .collect();

      const urgentShare =
        waiting
          .filter((t) => t.type === "urgence")
          .length / Math.max(1, waiting.length);
      return waitTimeEstimator(waiting.length, urgentShare);
    },
  }),
};

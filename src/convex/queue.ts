import { internal } from "convex/values";
import { Mutation, Query } from "convex/server";
import { v } from "convex/values";
import { ROLES } from "./schema";

/**
 * Queue domain helpers.
 *
 * Design notes (Benin public hospital context):
 * - Tickets are issued per hospital. "Number" is a sequential ticket-number
 *   that resets when a hospital is switched (in practice you would keep it
 *   per day; here we keep it globally for MVP simplicity).
 * - SMS/USSD is modeled in-app for the MVP: the patient "submits" a phone +
 *   short code and gets back a ticket + ETA. Real SMS gateways can be wired
 *   later through an action.
 * - Staff mutations are protected by role in the frontend via RequireAuth;
 *   in a production app you would also gate these server-side.
 */

const waitTimeEstimator = (
  waitingCount: number,
  urgentShare: number,
  meanSlotMinutes: number = 6,
): number => {
  // Very rough ETA: each waiting patient gets a "slot" of meanSlotMinutes.
  // Urgent patients are interleaved faster, so they effectively shorten the
  // ETA for urgent tickets a bit.
  const effectiveCount = Math.max(0, waitingCount - 1);
  const urgentPenalty = urgentShare * effectiveCount * 0.4;
  const minutes = (effectiveCount * meanSlotMinutes) - urgentPenalty;
  return Math.max(5, Math.round(minutes));
};

export const hoursSince = (timestampMs: number, refMs: number): number => {
  return (refMs - timestampMs) / 1000 / 60 / 60;
};

export const dateKey = (ms: number): number => {
  // local-ish day bucket (ms since epoch at midnight, UTC)
  const d = new Date(ms);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
};

export const hospitalStanding = (
  waitingWaiting: Array<{ _id: string; type: string }>,
  currentServeIndex: number,
): { nextNumber: number; position: number; urgentCount: number } => {
  const urgentIds = waitingWaiting.filter((t) => t.type === "urgence").map((t) => t._id);
  const nonUrgent = waitingWaiting.filter((t) => t.type !== "urgence");

  // For this MVP we keep a simple policy: urgent patients are served before
  // non-urgent when no patient is currently being served. Once a patient is
  // "present", they are served in FIFO within their urgency band.
  const position = waitingWaiting.findIndex((t) => t._id);
  const nextNumber = currentServeIndex + 1;
  const urgentCount = urgentIds.length;

  return { nextNumber, position, urgentCount };
};

// ---------- Hospitals ----------

export const getActiveHospitals = () => {
  return convex.query(\"hospitals\", async (ctx) => {
    const rows = await ctx.db
      .query(\"hospitals\", (q) => q.where((h) => h.active))
      .collect();
    return rows;
  });
};

// ---------- Tickets ----------

export const listWaitingTickets = () => {
  return convex.query(\"tickets\", async (ctx) => {
    const rows = await ctx.db
      .query(\"tickets\", (q) =>
        q.where((t) => t.status === \"waiting\").sortBy(\"createdAt\"),
      )
      .collect();
    return rows;
  });
};

export const listHospitalWaitingTickets = (hospitalId: string) => {
  return convex.query(\"tickets\", async (ctx) => {
    const rows = await ctx.db
      .query(\"tickets\", (q) =>
        q
          .where((t) => t.hospitalId === hospitalId && t.status === \"waiting\")
          .sortBy(\"createdAt\"),
      )
      .collect();
    return rows;
  });
};

export const listRecentTickets = (hospitalId: string, limit = 20) => {
  return convex.query(\"tickets\", async (ctx) => {
    const rows = await ctx.db
      .query(\"tickets\", (q) =>
        q
          .where((t) => t.hospitalId === hospitalId)
          .sortBy(\"createdAt\")
          .take(limit),
      )
      .collect();
    return rows;
  });
};

export const getTicket = (ticketId: string) => {
  return convex.query(\"tickets\", async (ctx) => {
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) return null;
    const patient = await ctx.db.get(ticket.patientId);
    return { ...ticket, patient };
  });
};

// ---------- Notifications ----------

export const listPatientNotifications = (patientId: string) => {
  return convex.query(\"notifications\", async (ctx) => {
    const rows = await ctx.db
      .query(\"notifications\", (q) => q.where((n) => n.patientId === patientId))
      .sortBy(\"deliveredAt\");
    // sortBy returns ascending; reverse for newest-first UI
    const collected = await rows;
    return collected.reverse();
  });
};

// ---------- Stats ----------

export const listDailyStats = (hospitalId: string) => {
  return convex.query(\"dailyStats\", async (ctx) => {
    const rows = await ctx.db
      .query(\"dailyStats\", (q) =>
        q.where((s) => s.hospitalId === hospitalId).sortBy(\"date\"),
      )
      .collect();
    return rows;
  });
};

// ---------- Mutations ----------

export const queue = {
  /**
   * Register (or reuse) a patient by phone and hospital.
   */
  ensurePatient: Mutation(async (ctx, args) => {
    const { phone, hospitalId, displayName } = args;

    const existing = await ctx.db
      .query(\"patients\", (q) =>
        q.where((p) => p.phone === phone && p.hospitalId === hospitalId),
      )
      .first();

    if (existing) {
      if (displayName && !existing.displayName) {
        await ctx.db.patch(existing, { displayName });
      }
      return existing;
    }

    const patient = await ctx.db.insert(\"patients\", {
      phone,
      hospitalId,
      displayName: displayName ?? \"\",
      createdAt: ctx.now,
    });

    return patient;
  }),

  /**
   * Issue a new ticket for a patient.
   * Returns the ticket plus current queue position + ETA.
   */
  issueTicket: Mutation(async (ctx, args) => {
    const { patientId, hospitalId, type } = args;

    // current waiting count for ETA
    const waiting = await ctx.db
      .query(\"tickets\", (q) =>
        q.where((t) => t.hospitalId === hospitalId && t.status === \"waiting\"),
      )
      .collect();

    const urgentShare = waiting.filter((t) => t.type === \"urgence\").length / Math.max(1, waiting.length);
    const etaMinutes = waitTimeEstimator(waiting.length, urgentShare);

    const hospital = await ctx.db.get(hospitalId);
    if (!hospital) throw new Error(\"Hospital not found\");

    // Sequential ticket number
    const number = hospital.currentServeIndex + 1 + waiting.length;

    const ticket = await ctx.db.insert(\"tickets\", {
      patientId,
      hospitalId,
      number,
      type,
      status: \"waiting\",
      createdAt: ctx.now,
      etaAt: ctx.now + etaMinutes * 60 * 1000,
    });

    // Update hospital's next serve index
    await ctx.db.patch(hospitalId, {
      currentServeIndex: hospital.currentServeIndex + 1,
    });

    // Notify patient (in-app channel for MVP)
    await ctx.db.insert(\"notifications\", {
      ticketId: ticket,
      patientId,
      kind: \"eta\",
      message: `Ticket ${number} (${type}). Temps d'attente estimé: ~${etaMinutes} min.`,
      deliveredAt: ctx.now,
      channel: \"inApp\",
    });

    return {
      ticket,
      position: waiting.length + 1,
      etaMinutes,
    };
  }),

  /**
   * Staff action: call the next waiting patient (prefer urgent).
   */
  callNext: Mutation(async (ctx, args) => {
    const { hospitalId, servedBy } = args;

    const waiting = await ctx.db
      .query(\"tickets\", (q) =>
        q
          .where((t) => t.hospitalId === hospitalId && t.status === \"waiting\")
          .sortBy(\"createdAt\"),
      )
      .collect();

    if (waiting.length === 0) {
      return { called: null };
    }

    // Prefer urgent first
    const urgent = waiting.filter((t) => t.type === \"urgence\");
    const chosen = urgent.length > 0 ? urgent[0] : waiting[0];

    await ctx.db.patch(chosen._id, {
      status: \"called\",
      calledAt: ctx.now,
    });

    await ctx.db.insert(\"notifications\", {
      ticketId: chosen._id,
      patientId: chosen.patientId,
      kind: \"called\",
      message: `C'est votre tour. Ticket ${chosen.number}. Présentez-vous au guichet.`,
      deliveredAt: ctx.now,
      channel: \"inApp\",
    });

    await ctx.db.patch(hospitalId, {
      lastServeAt: ctx.now,
    });

    return { called: chosen._id };
  }),

  /**
   * Staff action: mark the currently-called patient as present.
   */
  markPresent: Mutation(async (ctx, args) => {
    const { ticketId } = args;
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error(\"Ticket not found\");
    if (ticket.status !== \"called\" && ticket.status !== \"waiting\") {
      throw new Error(\"Ticket is not waiting or called\");
    }

    await ctx.db.patch(ticketId, {
      status: \"present\",
      presentAt: ctx.now,
    });

    await ctx.db.insert(\"notifications\", {
      ticketId,
      patientId: ticket.patientId,
      kind: \"presentIn30\",
      message: `Present. Votre consultation commencera sous peu.`,
      deliveredAt: ctx.now,
      channel: \"inApp\",
    });

    return { ticket: ticketId };
  }),

  /**
   * Staff action: mark patient as served. Updates stats.
   */
  markServed: Mutation(async (ctx, args) => {
    const { ticketId, servedBy } = args;
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error(\"Ticket not found\");
    if (ticket.status !== \"present\" && ticket.status !== \"called\") {
      throw new Error(\"Ticket must be present or called before serving\");
    }

    const waitMinutes = ticket.presentAt
      ? (ticket.presentAt - ticket.createdAt) / 1000 / 60
      : (ticket.calledAt
          ? (ticket.calledAt - ticket.createdAt) / 1000 / 60
          : 0);

    await ctx.db.patch(ticketId, {
      status: \"served\",
      servedAt: ctx.now,
      servedBy: servedBy ?? \"\",
    });

    await ctx.db.insert(\"notifications\", {
      ticketId,
      patientId: ticket.patientId,
      kind: \"served\",
      message: `Ticket ${ticket.number}: consultation terminée.`,
      deliveredAt: ctx.now,
      channel: \"inApp\",
    });

    // Update daily stats atomically-ish (best-effort for MVP)
    const day = dateKey(ticket.createdAt);
    const existing = await ctx.db
      .query(\"dailyStats\", (q) =>
        q.where((s) => s.hospitalId === ticket.hospitalId && s.date === day),
      )
      .first();

    if (existing) {
      const urgentShare = ticket.type === \"urgence\" ? 1 : 0;
      await ctx.db.patch(existing._id, {
        totalIssued: existing.totalIssued + 0,
        totalServed: existing.totalServed + 1,
        avgWaitMinutes: existing.avgWaitMinutes
          ? (existing.avgWaitMinutes + waitMinutes) / 2
          : waitMinutes,
        urgentShare: existing.urgentShare + urgentShare,
      });
    } else {
      await ctx.db.insert(\"dailyStats\", {
        hospitalId: ticket.hospitalId,
        date: day,
        totalIssued: 0,
        totalServed: 1,
        avgWaitMinutes: waitMinutes,
        urgentShare: ticket.type === \"urgence\" ? 1 : 0,
      });
    }

    return { ticket: ticketId };
  }),

  /**
   * Patient action: confirm they are on-site (switches status to present
   * if still waiting/called). Simulates the "send SMS/USSD to confirm"
   * flow for the MVP.
   */
  confirmPresence: Mutation(async (ctx, args) => {
    const { ticketId } = args;
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error(\"Ticket not found\");
    if (ticket.status !== \"waiting\" && ticket.status !== \"called\") {
      throw new Error(\"Ticket is no longer waiting/called\");
    }

    await ctx.db.patch(ticketId, {
      status: \"present\",
      presentAt: ctx.now,
    });

    await ctx.db.insert(\"notifications\", {
      ticketId,
      patientId: ticket.patientId,
      kind: \"presentIn30\",
      message: `Présent dans la file. Votre tour arrive sous peu.`,
      deliveredAt: ctx.now,
      channel: \"inApp\",
    });

    return { ticket: ticketId };
  }),

  /**
   * Admin action: mark a ticket as no-show.
   */
  markNoShow: Mutation(async (ctx, args) => {
    const { ticketId } = args;
    const ticket = await ctx.db.get(ticketId);
    if (!ticket) throw new Error(\"Ticket not found\");

    await ctx.db.patch(ticketId, {
      status: \"noShow\",
    });

    return { ticket: ticketId };
  }),

  /**
   * Seed default hospitals if none exist (convenience for first run).
   */
  seedDefaultHospitals: Mutation(async (ctx) => {
    const existing = await ctx.db
      .query(\"hospitals\", (q) => q.where((h) => h.active))
      .first();

    if (existing) return;

    const hospitals = [
      {
        name: \"CNHU de Cotonou\",
        shortCode: \"CNHU\",
        city: \"Cotonou\",
        address: \"Cotonou, Bénin\",
        active: true,
        currentServeIndex: 0,
        lastServeAt: null,
        createdAt: ctx.now,
      },
      {
        name: \"CHU-MEL\",
        shortCode: \"CHU-MEL\",
        city: \"Cotonou\",
        address: \"Cotonou, Bénin\",
        active: true,
        currentServeIndex: 0,
        lastServeAt: null,
        createdAt: ctx.now,
      },
      {
        name: \"Hôpital de zone — Lokossa\",
        shortCode: \"LOKO\",
        city: \"Lokossa\",
        address: \"Lokossa, Bénin\",
        active: true,
        currentServeIndex: 0,
        lastServeAt: null,
        createdAt: ctx.now,
      },
      {
        name: \"Hôpital de zone — Parakou\",
        shortCode: \"PARA\",
        city: \"Parakou\",
        address: \"Parakou, Bénin\",
        active: true,
        currentServeIndex: 0,
        lastServeAt: null,
        createdAt: ctx.now,
      },
      {
        name: \"Hôpital de zone — Djougou\",
        shortCode: \"DJOU\",
        city: \"Djougou\",
        address: \"Djougou, Bénin\",
        active: true,
        currentServeIndex: 0,
        lastServeAt: null,
        createdAt: ctx.now,
      },
    ];

    for (const h of hospitals) {
      await ctx.db.insert(\"hospitals\", h);
    }
  }),
};

// ---------- Queries (exported for convenience) ----------

export const queueQuery = {
  getHospital: (hospitalId: string) => {
    return convex.query(\"hospitals\", async (ctx) => {
      return await ctx.db.get(hospitalId);
    });
  },
  getWaitingCount: (hospitalId: string) => {
    return convex.query(\"tickets\", async (ctx) => {
      const count = await ctx.db
        .query(\"tickets\", (q) =>
          q.where((t) => t.hospitalId === hospitalId && t.status === \"waiting\"),
        )
        .length();
      return count;
    });
  },
  getHospitalEta: (hospitalId: string) => {
    return convex.query(\"tickets\", async (ctx) => {
      const waiting = await ctx.db
        .query(\"tickets\", (q) =>
          q.where((t) => t.hospitalId === hospitalId && t.status === \"waiting\"),
        )
        .collect();

      const urgentShare =
        waiting.filter((t) => t.type === \"urgence\").length / Math.max(1, waiting.length);
      return waitTimeEstimator(waiting.length, urgentShare);
    });
  },
};

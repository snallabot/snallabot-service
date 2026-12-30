import { FieldValue } from "firebase-admin/firestore";
import db from "../../db/firebase";
import type { ChannelId, MessageId } from "../settings_db";

const activeChecks = db.collection("active_checks");
const HOUR = 60 * 60 * 1000;

export type ActiveCheck = {
  channel: ChannelId;
  messageId: MessageId;
  message: string;
  notifyInterval: number;
  participants: string[];
  pending: string[];
  nextReminderAt?: number;
};

const ActiveCheckDB = {
  // Reserve one post per guild before pinging anyone. A crashed sender must not
  // prevent the league from starting another check indefinitely.
  async reserve(guildId: string, deletedMessageId?: string) {
    const ref = activeChecks.doc(guildId);
    return db.runTransaction(async transaction => {
      const snapshot = await transaction.get(ref);
      const current = snapshot.data() as ActiveCheck | { startingAt: number } | undefined;
      if (current && "messageId" in current) {
        if (current.messageId.id !== deletedMessageId) return { existing: current };
      } else if (current && Date.now() - current.startingAt < 60_000) {
        return { startingAt: undefined };
      }
      const startingAt = Date.now();
      transaction.set(ref, { startingAt });
      return { startingAt };
    });
  },

  async finishStart(guildId: string, startingAt: number, check?: ActiveCheck) {
    const ref = activeChecks.doc(guildId);
    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(ref);
      if (snapshot.get("startingAt") !== startingAt) throw new Error("Active check start expired");
      if (check) {
        transaction.set(ref, { ...check, nextReminderAt: Date.now() + check.notifyInterval * HOUR });
      } else {
        transaction.delete(ref);
      }
    });
  },

  async checkIn(guildId: string, messageId: string, userId: string) {
    const ref = activeChecks.doc(guildId);
    return db.runTransaction(async transaction => {
      const current = (await transaction.get(ref)).data() as ActiveCheck | undefined;
      if (current?.messageId?.id !== messageId) return "closed";
      if (!current.participants.includes(userId)) return "unassigned";
      if (!current.pending.includes(userId)) return "already";
      const pending = current.pending.filter(id => id !== userId);
      transaction.update(ref, {
        pending,
        ...(pending.length === 0 && { nextReminderAt: FieldValue.delete() }),
      });
      return "checked";
    });
  },

  async end(guildId: string, messageId: string) {
    const ref = activeChecks.doc(guildId);
    return db.runTransaction(async transaction => {
      const current = (await transaction.get(ref)).data() as ActiveCheck | undefined;
      if (current?.messageId?.id !== messageId) return;
      transaction.delete(ref);
      return current;
    });
  },

  async dueReminders() {
    const snapshot = await activeChecks.where("nextReminderAt", "<=", Date.now()).get();
    return snapshot.docs.map(doc => ({ guildId: doc.id, check: doc.data() as ActiveCheck }));
  },

  // Re-read after the pinger's query so overlapping runs can't both send a
  // reminder, and include any check-ins that happened while the job was queued.
  async claimReminder(guildId: string, messageId: string) {
    const ref = activeChecks.doc(guildId);
    return db.runTransaction(async transaction => {
      const current = (await transaction.get(ref)).data() as ActiveCheck | undefined;
      if (current?.messageId?.id !== messageId || !current.pending.length) return;
      if (!current.nextReminderAt || current.nextReminderAt > Date.now()) return;
      const nextReminderAt = Date.now() + current.notifyInterval * HOUR;
      transaction.update(ref, { nextReminderAt });
      return { ...current, nextReminderAt };
    });
  },

  async retryReminder(guildId: string, check: ActiveCheck) {
    const ref = activeChecks.doc(guildId);
    await db.runTransaction(async transaction => {
      const current = (await transaction.get(ref)).data() as ActiveCheck | undefined;
      if (current?.messageId?.id === check.messageId.id && current.nextReminderAt === check.nextReminderAt) {
        transaction.update(ref, { nextReminderAt: Date.now() });
      }
    });
  },
};

export default ActiveCheckDB;

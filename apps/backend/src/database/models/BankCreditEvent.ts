import mongoose, { Schema, Document } from 'mongoose';

export interface BankCreditEventDocument extends Document {
  utr: string;
  amount: number;
  currency: string;
  sender?: string;
  source: string;
  rawText?: string;
  receivedAt: Date;
  consumedByOrderId?: string;
  consumedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const BankCreditEventSchema = new Schema<BankCreditEventDocument>(
  {
    utr: { type: String, required: true, unique: true, index: true },
    amount: { type: Number, required: true },
    currency: { type: String, default: 'INR' },
    sender: { type: String },
    source: { type: String, default: 'upi_alert' },
    rawText: { type: String },
    receivedAt: { type: Date, default: Date.now },
    consumedByOrderId: { type: String, index: true },
    consumedAt: { type: Date },
  },
  { timestamps: true }
);

export const BankCreditEvent = mongoose.model<BankCreditEventDocument>(
  'BankCreditEvent',
  BankCreditEventSchema,
  'bank_credit_events'
);

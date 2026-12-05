import mongoose, { Schema, Document } from 'mongoose';
import type { IWalletTransaction } from '@arjun/types';

export interface WalletTransactionDocument extends Omit<IWalletTransaction, '_id'>, Document {}

const WalletTransactionSchema = new Schema<WalletTransactionDocument>(
  {
    customerId: { type: String, required: true, index: true },
    type: {
      type: String,
      enum: ['credit', 'debit', 'refund', 'razorpay_topup', 'webhook_topup'],
      required: true,
      index: true,
    },
    amount: { type: Number, required: true },
    balanceAfter: { type: Number, required: true },
    currency: { type: String, default: 'INR' },
    description: { type: String, required: true },
    referenceId: { type: String, index: true },
    apiId: { type: String },
    apiSlug: { type: String },
    costPerHit: { type: Number },
    creditsGranted: { type: Number },
    createdBy: { type: String, required: true },
  },
  { timestamps: true }
);

WalletTransactionSchema.index({ customerId: 1, createdAt: -1 });

export const WalletTransaction = mongoose.model<WalletTransactionDocument>(
  'WalletTransaction',
  WalletTransactionSchema,
  'wallet_transactions'
);

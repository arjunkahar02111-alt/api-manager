import mongoose, { Schema, Document } from 'mongoose';
import type { IPaymentOrder } from '@arjun/types';

export interface PaymentOrderDocument extends Omit<IPaymentOrder, '_id'>, Document {}

const PaymentOrderSchema = new Schema<PaymentOrderDocument>(
  {
    orderId: { type: String, required: true, unique: true, index: true },
    provider: { type: String, enum: ['razorpay', 'razorpay_me', 'cashfree', 'generic_webhook'], required: true },
    customerId: { type: String, index: true },
    customerUsername: { type: String },
    planId: { type: String },
    amount: { type: Number, required: true },
    currency: { type: String, default: 'INR' },
    purpose: {
      type: String,
      enum: ['wallet_topup', 'plan_renewal', 'new_key_provision'],
      default: 'wallet_topup',
    },
    extendDays: { type: Number },
    paymentLinkUrl: { type: String },
    upiUri: { type: String },
    razorpayOrderId: { type: String, index: true },
    razorpayPaymentLinkId: { type: String, index: true },
    razorpayQrId: { type: String, index: true },
    razorpayQrImageUrl: { type: String },
    qrCodeData: { type: String },
    cashfreeOrderId: { type: String, index: true },
    cashfreePaymentSessionId: { type: String },
    providerPaymentId: { type: String, index: true },
    utr: { type: String, unique: true, sparse: true, index: true },
    verificationSource: { type: String },
    status: {
      type: String,
      enum: ['created', 'paid', 'failed', 'expired'],
      default: 'created',
      index: true,
    },
    metadata: { type: Schema.Types.Mixed },
    createdBy: { type: String, required: true },
    paidAt: { type: Date },
  },
  { timestamps: true }
);

export const PaymentOrder = mongoose.model<PaymentOrderDocument>(
  'PaymentOrder',
  PaymentOrderSchema,
  'payment_orders'
);

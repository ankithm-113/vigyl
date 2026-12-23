import type { Metadata } from 'next';
import { Checkout } from '@/components/Checkout';
import { content } from '@/lib/content';

export const metadata: Metadata = {
  title: content.checkout.meta.title,
  description: content.checkout.meta.description,
};

export default function CheckoutPage() {
  return <Checkout />;
}

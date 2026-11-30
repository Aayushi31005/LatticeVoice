import { getCardNumber } from './payment.js';

export function checkout(user) {
  const cardNumber = getCardNumber(user);
  return { ok: true, lastFour: cardNumber.slice(-4) };
}

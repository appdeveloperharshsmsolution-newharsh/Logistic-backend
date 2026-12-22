// Parcel pricing for the mobile app. The app shows the same numbers as a preview
// (LogistixApplication-main/src/data/mockData.js); the price saved on a shipment always comes from here.

export const VEHICLES = [
  { key: 'Bike', maxKg: 10, base: 40, perKm: 8, perKg: 5, eta: '45 min' },
  { key: 'Mini Truck', maxKg: 500, base: 250, perKm: 18, perKg: 2, eta: '2 hrs' },
  { key: 'Truck', maxKg: 3000, base: 800, perKm: 32, perKg: 1, eta: '5 hrs' },
];

export const PROMOS = { FAST20: { pct: 20, expressOnly: true } };

/** Stand-in for a maps API: a stable distance for any two city names. */
export function distanceKm(fromCity = '', toCity = '') {
  if (!fromCity || !toCity) return 0;
  if (fromCity.trim().toLowerCase() === toCity.trim().toLowerCase()) return 6 + ((fromCity.length * 7) % 15);
  const seed = (fromCity + toCity).split('').reduce((s, c) => s + c.charCodeAt(0), 0);
  return 40 + (seed % 360);
}

export function quote({ vehicle, weight, distance, express, insurance, promo }) {
  const v = VEHICLES.find((x) => x.key === vehicle) ?? VEHICLES[0];
  const subtotal = v.base + Math.round(distance * v.perKm) + Math.round(weight * v.perKg);
  const expressCharge = express ? Math.round(subtotal * 0.5) : 0;
  const insuranceCharge = insurance ? 49 : 0;
  const gst = Math.round((subtotal + expressCharge) * 0.18);
  const total = subtotal + expressCharge + insuranceCharge + gst;
  const p = promo && PROMOS[promo];
  const discount = p && (!p.expressOnly || express) ? Math.round((total * p.pct) / 100) : 0;
  return {
    total: total - discount,
    discount,
    // The driver earns 70% of the fare before tax and extras, at least ₹60.
    driverPay: Math.max(60, Math.round(subtotal * 0.7)),
    eta: express ? `Today, ${v.eta}` : v.key === 'Bike' ? 'Today' : 'Tomorrow',
  };
}

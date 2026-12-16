export interface CatalogSeedProduct {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  currency: string;
  initialStock: number;
}

export const catalogSeed: CatalogSeedProduct[] = [
  {
    id: '11111111-1111-4111-8111-111111111101',
    name: 'Studio Headphones',
    description: 'Closed-back wireless headphones tuned for long listening sessions.',
    priceCents: 8900,
    currency: 'USD',
    initialStock: 25,
  },
  {
    id: '11111111-1111-4111-8111-111111111102',
    name: 'Mechanical Keyboard',
    description: 'Compact hot-swappable keyboard with tactile switches and a walnut frame.',
    priceCents: 12900,
    currency: 'USD',
    initialStock: 18,
  },
  {
    id: '11111111-1111-4111-8111-111111111103',
    name: 'Ceramic Pour-Over Set',
    description: 'Hand-glazed dripper and carafe for a slower morning routine.',
    priceCents: 4200,
    currency: 'USD',
    initialStock: 30,
  },
  {
    id: '11111111-1111-4111-8111-111111111104',
    name: 'Linen Desk Mat',
    description: 'Natural linen surface with a cork base, sized for full desk setups.',
    priceCents: 2800,
    currency: 'USD',
    initialStock: 40,
  },
  {
    id: '11111111-1111-4111-8111-111111111105',
    name: 'Portable SSD 1TB',
    description: 'Pocket-sized USB-C drive with fast reads and a shock-resistant shell.',
    priceCents: 10900,
    currency: 'USD',
    initialStock: 15,
  },
  {
    id: '11111111-1111-4111-8111-111111111106',
    name: 'Smart Desk Lamp',
    description: 'Warm-to-cool dimmable light with a clean aluminum arm.',
    priceCents: 5600,
    currency: 'USD',
    initialStock: 22,
  },
  {
    id: '11111111-1111-4111-8111-111111111107',
    name: 'Insulated Travel Mug',
    description: 'Double-wall stainless mug that keeps coffee hot for hours.',
    priceCents: 2400,
    currency: 'USD',
    initialStock: 50,
  },
  {
    id: '11111111-1111-4111-8111-111111111108',
    name: 'Noise-Cancelling Earbuds',
    description: 'Compact earbuds with adaptive noise cancellation and a pocket case.',
    priceCents: 9900,
    currency: 'USD',
    initialStock: 12,
  },
  {
    id: '11111111-1111-4111-8111-111111111109',
    name: 'Walnut Laptop Stand',
    description: 'Angled solid-walnut riser that keeps laptops cool and desks clear.',
    priceCents: 6400,
    currency: 'USD',
    initialStock: 16,
  },
  {
    id: '11111111-1111-4111-8111-111111111110',
    name: 'Braided USB-C Cable',
    description: 'Two-meter braided cable with reinforced connectors for daily carry.',
    priceCents: 1900,
    currency: 'USD',
    initialStock: 60,
  },
];

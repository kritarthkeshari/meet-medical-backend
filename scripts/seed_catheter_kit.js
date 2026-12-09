const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function main() {
  const catheterKit = {
    enabled: true,
    kitName: "Complete Foley Catheter Kit (Adult)",
    brand: "Rusch (Teleflex)",
    badge: "Trusted Brand",
    tags: ["Size: 14/16 Fr", "2-Way", "Sterile", "With Urine Bag"],
    price: 399,
    strikePrice: 599,
    isIncludedInPackage: false,
    images: [
      "https://images.unsplash.com/photo-1584308666744-24d5c474f2ae?w=800&auto=format&fit=crop&q=80",
      "https://images.unsplash.com/photo-1583947215259-38e31be8751f?w=800&auto=format&fit=crop&q=80",
      "https://images.unsplash.com/photo-1579684385127-1ef15d508118?w=800&auto=format&fit=crop&q=80",
      "https://images.unsplash.com/photo-1584515979956-d9f6e5d09982?w=800&auto=format&fit=crop&q=80"
    ],
    items: [
      {
        id: "item_catheter",
        name: "Foley Catheter (2-Way)",
        spec: "14 Fr / 16 Fr",
        icon: "pipette",
        price: 120,
        allowIndividual: true
      },
      {
        id: "item_urobag",
        name: "Urine Bag (2000 ml)",
        spec: "2000 ml Anti-reflux",
        icon: "droplet",
        price: 90,
        allowIndividual: true
      },
      {
        id: "item_syringe",
        name: "Syringe (10 ml)",
        spec: "10 ml Sterile",
        icon: "syringe",
        price: 20,
        allowIndividual: true
      },
      {
        id: "item_gloves",
        name: "Sterile Gloves",
        spec: "Pair (Surgical)",
        icon: "hand",
        price: 30,
        allowIndividual: true
      },
      {
        id: "item_jelly",
        name: "Lubricant Jelly",
        spec: "Lignocaine 2%",
        icon: "tube",
        price: 40,
        allowIndividual: true
      },
      {
        id: "item_swab",
        name: "Antiseptic Swab",
        spec: "Povidone Iodine",
        icon: "sparkles",
        price: 25,
        allowIndividual: true
      },
      {
        id: "item_dressing",
        name: "Sterile Dressing",
        spec: "Absorbent Gauze",
        icon: "square",
        price: 45,
        allowIndividual: true
      },
      {
        id: "item_sheet",
        name: "Disposable Sheet",
        spec: "Underpad Mat",
        icon: "layers",
        price: 29,
        allowIndividual: true
      }
    ],
    specifications: [
      { label: "Brand", value: "Rusch (Teleflex)" },
      { label: "Type", value: "Foley Catheter (2-Way)" },
      { label: "Size", value: "14 Fr / 16 Fr (Adult)" },
      { label: "Material", value: "Silicone (Biocompatible)" }
    ],
    additionalProducts: [
      {
        id: "prod_extra_urobag",
        name: "Extra Urine Bag (2000 ml)",
        price: 90,
        description: "Backup drainage bag with anti-reflux valve"
      },
      {
        id: "prod_leg_strap",
        name: "Catheter Leg Bag Strap",
        price: 149,
        description: "Comfortable elastic strap for mobility"
      },
      {
        id: "prod_micropore_tape",
        name: "Medical Micropore Tape",
        price: 49,
        description: "Hypoallergenic anchoring tape"
      }
    ]
  };

  const service = await prisma.nursingService.findFirst({
    where: {
      name: { contains: "Catheter", mode: "insensitive" }
    }
  });

  if (!service) {
    console.log("No catheter service found");
    return;
  }

  await prisma.nursingService.update({
    where: { id: service.id },
    data: {
      medicalKit: catheterKit
    }
  });

  console.log(`Successfully updated medicalKit for "${service.name}" (${service.id})`);
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());

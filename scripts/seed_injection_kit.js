const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function main() {
  const injectionKit = {
    enabled: true,
    kitName: "Sterile Injection & Syringe Administration Kit",
    brand: "BD (Becton Dickinson) / Dispovan",
    badge: "Hospital-Grade Sterile",
    tags: ["Sterile Disposables", "Single-Use", "Auto-Disable", "Latex-Free"],
    price: 149,
    strikePrice: 249,
    isIncludedInPackage: true,
    images: [
      "https://images.unsplash.com/photo-1584308666744-24d5c474f2ae?w=800&auto=format&fit=crop&q=80",
      "https://images.unsplash.com/photo-1579684385127-1ef15d508118?w=800&auto=format&fit=crop&q=80",
      "https://images.unsplash.com/photo-1583947215259-38e31be8751f?w=800&auto=format&fit=crop&q=80"
    ],
    items: [
      {
        id: "item_dispovan_syringe_2ml",
        name: "Dispovan Sterile Syringe (2ml / 5ml)",
        spec: "Sterile Luer-Lok with 24G Needle",
        icon: "syringe",
        price: 25,
        allowIndividual: true
      },
      {
        id: "item_dispovan_syringe_10ml",
        name: "BD Precision Syringe (10ml)",
        spec: "10 ml Single-Use",
        icon: "syringe",
        price: 35,
        allowIndividual: true
      },
      {
        id: "item_alcohol_swabs",
        name: "Antiseptic Isopropyl Alcohol Swabs",
        spec: "70% IPA • Pack of 4",
        icon: "square",
        price: 20,
        allowIndividual: true
      },
      {
        id: "item_cotton_gauze",
        name: "Sterile Cotton Swabs & Gauze Pad",
        spec: "Sterilized Medical Cotton",
        icon: "layers",
        price: 20,
        allowIndividual: true
      },
      {
        id: "item_surgical_gloves",
        name: "Sterile Nitrile Gloves",
        spec: "Powder-Free Surgical Pair",
        icon: "hand",
        price: 35,
        allowIndividual: true
      },
      {
        id: "item_bandaid",
        name: "Hypoallergenic Post-Injection Spot Bandage",
        spec: "Waterproof Round Spot",
        icon: "square",
        price: 15,
        allowIndividual: true
      }
    ],
    specifications: [
      { label: "Manufacturer", value: "BD & Dispovan (HMD)" },
      { label: "Sterilization", value: "Ethylene Oxide (EO) Gas" },
      { label: "Packaging", value: "Blister-Pack Sealed Unit" },
      { label: "Standards", value: "ISO 7886-1 & CE Certified" }
    ],
    additionalProducts: [
      {
        id: "prod_extra_syringes_pack",
        name: "Extra BD Insulin / SubQ Syringes (Pack of 5)",
        price: 80,
        description: "Ultra-fine 31G needle syringes for sensitive subcutaneous injections"
      },
      {
        id: "prod_disposal_container",
        name: "Rigid Sharps Disposal Safety Container",
        price: 120,
        description: "Biohazard puncture-resistant container for safe sharp disposal"
      }
    ]
  };

  const service = await prisma.nursingService.findFirst({
    where: {
      name: { contains: "Injection", mode: "insensitive" }
    }
  });

  if (!service) {
    console.log("No injection service found");
    return;
  }

  await prisma.nursingService.update({
    where: { id: service.id },
    data: {
      medicalKit: injectionKit
    }
  });

  console.log(`Successfully updated medicalKit for "${service.name}" (${service.id})`);
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect());

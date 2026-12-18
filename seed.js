import "dotenv/config";
import { MongoClient } from "mongodb";

const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
  throw new Error("Set MONGODB_URI in .env first");
}

const client = new MongoClient(MONGODB_URI);

async function seed() {
  try {
    await client.connect();

    console.log("MongoDB connected successfully!");

    const db = client.db();

    // Categories
    const categories = db.collection("categories");

    await categories.deleteMany({});

    await categories.insertMany([
      {
        name: "Wedding",
        description: "Wedding catering services",
        image: "",
      },
      {
        name: "Birthday",
        description: "Birthday party catering",
        image: "",
      },
      {
        name: "Corporate",
        description: "Corporate event catering",
        image: "",
      },
      {
        name: "Social Events",
        description: "Special social event catering",
        image: "",
      },
    ]);

    console.log("Categories inserted successfully!");

    console.log("Database seeding completed!");
  } catch (error) {
    console.error("Seeding failed:", error);
    process.exitCode = 1;
  } finally {
    await client.close();
  }
}

seed();

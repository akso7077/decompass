// Seed a throwaway demo DB with fictional data for screenshots.
const d = db.getSiblingDB("shop");
d.dropDatabase();
const cities = ["Lisbon", "Austin", "Pune", "Osaka", "Nairobi", "Toronto", "Berlin", "Lima"];
const plans = ["free", "pro", "team"];
const users = [];
for (let i = 0; i < 5000; i++) {
  users.push({
    name: "user_" + i,
    email: "user" + i + "@example.com",
    city: cities[i % cities.length],
    plan: plans[i % 3],
    age: 18 + (i * 7) % 50,
    signedUp: new Date(Date.UTC(2024, i % 12, 1 + (i % 28))),
    tags: i % 4 === 0 ? ["beta", "newsletter"] : ["newsletter"],
  });
}
d.users.insertMany(users);
d.users.createIndex({ email: 1 }, { unique: true });
d.users.createIndex({ city: 1, plan: 1 });
const orders = [];
for (let i = 0; i < 20000; i++) {
  orders.push({ userId: "user_" + (i % 5000), total: NumberDecimal(((i * 37) % 900 + 9.99).toFixed(2)), status: ["paid", "shipped", "refunded"][i % 3], items: 1 + (i % 5), createdAt: new Date(Date.UTC(2025, i % 12, 1 + (i % 28))) });
}
d.orders.insertMany(orders);
d.orders.createIndex({ userId: 1, createdAt: -1 });
d.getSiblingDB("analytics").events.insertMany([{ type: "pageview", path: "/", ts: new Date() }, { type: "click", path: "/pricing", ts: new Date() }]);
print("seeded", d.users.countDocuments(), d.orders.countDocuments());

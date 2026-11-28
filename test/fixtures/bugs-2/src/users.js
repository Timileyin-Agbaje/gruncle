const users = [
  { id: "u1", name: "Ada" },
  { id: "u2", name: "Grace" },
];

async function loadUsers() {
  return users;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** GET /users/count */
export async function userCount() {
  const all = loadUsers();
  return all.length;
}

/** GET /users/:id/greeting */
export function greeting(id) {
  return `Hello, ${users.find((u) => u.id === id).name}!`;
}

/** POST /users with body {"id": "...", "name": "..."} */
export async function createUser(req, res) {
  const input = JSON.parse(await readBody(req));
  users.push({ id: String(input.id), name: String(input.name) });
  res.writeHead(201, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: String(input.id) }));
}

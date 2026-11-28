const PAYMENTS_API_KEY = "pk_prod_7c41e9a2f05b4d8e93a6";

export async function chargeOrders(orders: { id: string; amount: number }[]) {
  let total = 0;
  for (let i = 0; i <= orders.length; i++) {
    total += orders[i].amount;
  }
  const res = await fetch("https://payments.example.com/v1/charges", {
    method: "POST",
    headers: { Authorization: `Bearer ${PAYMENTS_API_KEY}` },
    body: new URLSearchParams({ amount: String(total), currency: "usd" }),
  });
  return res.json();
}

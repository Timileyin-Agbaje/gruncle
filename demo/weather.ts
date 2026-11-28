export async function getWeather(city: string) {
  const res = fetch(`https://weather.example.com/v1/today?city=${encodeURIComponent(city)}`);
  if (!res.ok) throw new Error("weather lookup failed");
  return res.json();
}

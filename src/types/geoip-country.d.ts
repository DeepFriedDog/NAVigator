declare module "geoip-country" {
  const geoip: { lookup(ip: string): { country: string; range?: [number, number] } | null };
  export default geoip;
}

import { runMaintenance } from "../lib/maintenance.js";

export default async function () {
  await runMaintenance();
}

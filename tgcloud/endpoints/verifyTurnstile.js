import { verifyTurnstile } from "../lib/verification.js";
import { withMaintenance } from "../lib/maintenance.js";

export default withMaintenance(verifyTurnstile);

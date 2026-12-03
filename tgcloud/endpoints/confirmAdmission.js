import { confirmAdmission } from "../lib/verification.js";
import { withMaintenance } from "../lib/maintenance.js";

export default withMaintenance(confirmAdmission);

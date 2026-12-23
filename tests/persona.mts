// The test persona: the tests play calls whose owner is a test user called Alex (questions say "Alex, …"). The shipped app
// has no owner built in (engine/src/owner.ts); every test that runs engine code, in process or spawned, sets it here.
import { setOwner } from '../engine/src/owner.ts';
process.env.MC_OWNER_NAMES ??= 'alex,alexander,алекс,александр';
setOwner(process.env.MC_OWNER_NAMES.split(','));

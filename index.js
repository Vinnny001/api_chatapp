import { config, connectMongo, initPush } from '#shared';
import { createApp } from './src/app.js';
import { startGroupCallSweeper } from './src/routes/groupCalls.js';
import { startScheduler } from './src/routes/conversations.js';
import { migrateMlsRetention } from './src/models/Mls.js';
import { startPayoutDispatcher, upgradeMoneySettings } from './src/money/service.js';
import { fillTxnRefs, fixWalletIndexes } from './src/money/models.js';
import { startGroupFinanceSweeper, upgradeGroupFinance } from './src/groups/finance.js';

await connectMongo();
migrateMlsRetention(); // (in the background)
initPush();
startGroupCallSweeper();
startScheduler(); // scheduled messages
startPayoutDispatcher(); // withdrawals waiting to reach the M-Pesa server
startGroupFinanceSweeper(); // group votes, approvals, deadlines and refunds
fixWalletIndexes().catch((e) => console.error('[wallets] index', e.message));
upgradeMoneySettings().catch((e) => console.error('[money] settings', e.message));
fillTxnRefs().catch((e) => console.error('[money] references', e.message));
upgradeGroupFinance().catch((e) => console.error('[groups] upgrade', e.message));

createApp().listen(config.port, () => {
  console.log(`[api] listening on http://localhost:${config.port}`);
});

import { providerSlot, clearFaviconCache, type HostInput, type ProviderOptions } from "./lib/provider-plugin.js";

// Use function exports: default {server} makes Magpie ignore all other exports.
// Each distinct exported function registers one native Magpie Provider.
// Unused slots return empty hooks; no files are generated at runtime.
function slot(index: number) {
  return (input: HostInput, options?: ProviderOptions) => providerSlot(index, input, options);
}

const primary = slot(0);
export default Object.assign(primary, { server: primary });
export const Provider02 = slot(1);
export const Provider03 = slot(2);
export const Provider04 = slot(3);
export const Provider05 = slot(4);
export const Provider06 = slot(5);
export const Provider07 = slot(6);
export const Provider08 = slot(7);
export const Provider09 = slot(8);
export const Provider10 = slot(9);
export const Provider11 = slot(10);
export const Provider12 = slot(11);
export const Provider13 = slot(12);
export const Provider14 = slot(13);
export const Provider15 = slot(14);
export const Provider16 = slot(15);
export const Provider17 = slot(16);
export const Provider18 = slot(17);
export const Provider19 = slot(18);
export const Provider20 = slot(19);
export const Provider21 = slot(20);
export const Provider22 = slot(21);
export const Provider23 = slot(22);
export const Provider24 = slot(23);
export const Provider25 = slot(24);
export const Provider26 = slot(25);
export const Provider27 = slot(26);
export const Provider28 = slot(27);
export const Provider29 = slot(28);
export const Provider30 = slot(29);
export const Provider31 = slot(30);
export const Provider32 = slot(31);
export const Provider33 = slot(32);
export const Provider34 = slot(33);
export const Provider35 = slot(34);
export const Provider36 = slot(35);
export const Provider37 = slot(36);
export const Provider38 = slot(37);
export const Provider39 = slot(38);
export const Provider40 = slot(39);
export const Provider41 = slot(40);
export const Provider42 = slot(41);
export const Provider43 = slot(42);
export const Provider44 = slot(43);
export const Provider45 = slot(44);
export const Provider46 = slot(45);
export const Provider47 = slot(46);
export const Provider48 = slot(47);
export const Provider49 = slot(48);
export const Provider50 = slot(49);
export const Provider51 = slot(50);
export const Provider52 = slot(51);
export const Provider53 = slot(52);
export const Provider54 = slot(53);
export const Provider55 = slot(54);
export const Provider56 = slot(55);
export const Provider57 = slot(56);
export const Provider58 = slot(57);
export const Provider59 = slot(58);
export const Provider60 = slot(59);
export const Provider61 = slot(60);
export const Provider62 = slot(61);
export const Provider63 = slot(62);
export const Provider64 = slot(63);

// Export for testing
export { clearFaviconCache };

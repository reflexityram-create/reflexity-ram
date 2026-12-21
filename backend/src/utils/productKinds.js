// The catalog is server RAM plus a few enterprise SSD cards. An SSD card is stored as
// generation NVMe + form factor PCIe AIC; the two always go together.
const RAM_GENERATIONS = ['DDR4', 'DDR5'];
const RAM_FORM_FACTORS = ['UDIMM', 'SO-DIMM', 'RDIMM', 'LRDIMM'];
const STORAGE_GENERATION = 'NVMe';
const STORAGE_FORM_FACTOR = 'PCIe AIC';
const GENERATIONS = [...RAM_GENERATIONS, STORAGE_GENERATION];
const FORM_FACTORS = [...RAM_FORM_FACTORS, STORAGE_FORM_FACTOR];

const isStorage = (product) => product?.generation === STORAGE_GENERATION;
const kindMatches = (generation, formFactor) => (generation === STORAGE_GENERATION) === (formFactor === STORAGE_FORM_FACTOR);

module.exports = { GENERATIONS, FORM_FACTORS, STORAGE_GENERATION, STORAGE_FORM_FACTOR, isStorage, kindMatches };

'use strict';

/**
 * Search Console names countries with three letters ('usa'), Analytics with two
 * ('US'). The dashboard uses the three letter form everywhere (filters and row
 * keys). Pure.
 */

// ISO 3166-1: alpha-3 then alpha-2, plus xkk (Kosovo) as Google writes it.
const PAIRS = `
abwAW afgAF agoAO aiaAI alaAX albAL andAD areAE argAR armAM asmAS ataAQ atfTF atgAG ausAU autAT azeAZ
bdiBI belBE benBJ besBQ bfaBF bgdBD bgrBG bhrBH bhsBS bihBA blmBL blrBY blzBZ bmuBM bolBO braBR brbBB brnBN btnBT bvtBV bwaBW
cafCF canCA cckCC cheCH chlCL chnCN civCI cmrCM codCD cogCG cokCK colCO comKM cpvCV criCR cubCU cuwCW cxrCX cymKY cypCY czeCZ
deuDE djiDJ dmaDM dnkDK domDO dzaDZ ecuEC egyEG eriER eshEH espES estEE ethET finFI fjiFJ flkFK fraFR froFO fsmFM
gabGA gbrGB geoGE ggyGG ghaGH gibGI ginGN glpGP gmbGM gnbGW gnqGQ grcGR grdGD grlGL gtmGT gufGF gumGU guyGY
hkgHK hmdHM hndHN hrvHR htiHT hunHU idnID imnIM indIN iotIO irlIE irnIR irqIQ islIS isrIL itaIT jamJM jeyJE jorJO jpnJP
kazKZ kenKE kgzKG khmKH kirKI knaKN korKR kwtKW laoLA lbnLB lbrLR lbyLY lcaLC lieLI lkaLK lsoLS ltuLT luxLU lvaLV
macMO mafMF marMA mcoMC mdaMD mdgMG mdvMV mexMX mhlMH mkdMK mliML mltMT mmrMM mneME mngMN mnpMP mozMZ mrtMR msrMS mtqMQ musMU mwiMW mysMY mytYT
namNA nclNC nerNE nfkNF ngaNG nicNI niuNU nldNL norNO nplNP nruNR nzlNZ omnOM pakPK panPA pcnPN perPE phlPH plwPW pngPG polPL priPR prkKP prtPT pryPY psePS pyfPF
qatQA reuRE rouRO rusRU rwaRW sauSA sdnSD senSN sgpSG sgsGS shnSH sjmSJ slbSB sleSL slvSV smrSM somSO spmPM srbRS ssdSS stpST surSR svkSK svnSI sweSE swzSZ sxmSX sycSC syrSY
tcaTC tcdTD tgoTG thaTH tjkTJ tklTK tkmTM tlsTL tonTO ttoTT tunTN turTR tuvTV twnTW tzaTZ
ugaUG ukrUA umiUM uryUY usaUS uzbUZ vatVA vctVC venVE vgbVG virVI vnmVN vutVU wlfWF wsmWS yemYE zafZA zmbZM zweZW xkkXK
`.trim().split(/\s+/).map((p) => [p.slice(0, 3), p.slice(3)]);

const TO_TWO = new Map(PAIRS);
const TO_THREE = new Map(PAIRS.map(([three, two]) => [two, three]));
const names = new Intl.DisplayNames(['en'], { type: 'region' });
const SHORT = { HK: 'Hong Kong', MO: 'Macao', MM: 'Myanmar', CD: 'DR Congo', CG: 'Congo' };

/** 'usa' -> 'US', or null. */
const twoLetters = (three) => TO_TWO.get(String(three || '').toLowerCase()) || null;
/** 'US' -> 'usa', or null. */
const threeLetters = (two) => TO_THREE.get(String(two || '').toUpperCase()) || null;

/** The English name of a two or three letter code; 'Not known' for anything else. */
function countryName(code) {
  const c = String(code || '');
  const two = c.length === 3 ? twoLetters(c) : c.toUpperCase();
  if (!two || !TO_THREE.has(two)) return 'Not known';
  return SHORT[two] || names.of(two);
}

module.exports = { twoLetters, threeLetters, countryName, PAIRS };

'use strict';

/**
 * The website of a brand that an AI answer named, from its name alone.
 *
 *  findBrandSite('Zapier') -> { domain: 'zapier.com' | null, sure }
 *
 * A wrong logo is worse than none, so the answer is null unless all of this
 * holds:
 *  - the name is distinctive: made of common words, names of people and places
 *    or the words of a trade, it belongs to many companies ("Bright Smile
 *    Dental", "GreenLeaf", "Rossi");
 *  - <name>.com opens a home page that says exactly this name as its own (or
 *    <name>.ai for a name like "Peec AI"; "Otterly.AI" says its website itself);
 *  - nobody else has a website with this name on another ending.
 * `sure` false: a website did not answer, so it is worth asking again soon.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { brandWords, brandKey, labelOf, siteInName } = require('./domains');
const { readHome } = require('./homePage');
const { knownSite } = require('./knownBrands');

// Words that the list lacks and that many companies carry: other languages, places, made-up Latin.
const SHARED_NAMES = new Set(`
  terra nova luna sol verde vida casa bella alta altura verano invierno mundo cielo fuego agua tierra piedra azul roja blanco grande nuevo prima primo primus maxima optima optimum optimus ultima
  lumina lumen lumina lucida lucent solara solaris solis stella stellar astra astral astro aster celeste celestia cosmo cosmos galaxia orion sirius altair polaris nebula zephyr zenith nadir
  innova innovo innovate inova novus novo neo vita vitae vitalis vitalia viva vivo vivid salus sana sanus veritas verita vera veridian viridian virtus fortis fortuna fides fidelis libra
  everest fuji alpine alps andes sierra dakota sedona tahoe yukon denali kilimanjaro olympus olympia sparta athena atlas titan titanium apollo artemis hermes zeus nike hera helios selene phoenix
  elevate elevare elevado avanti avante avanta avantia avancer allegra allegro allure azura azure aurora aura auro aurum argento argentum platina luxe luxor luxora luxuria luxury
  synergia synergy synapse syntech technova technica technika infotech biotech medica medico medicus clinica curis cura curae sante gesund haus hof berg blau grun nord nordic nordica scandia
  imperia imperial regal regalia regent royale majestic prestige prestigio excellentia excelsior exceed excela nexa nexus nexo vertex vortex apex axis axiom axia integra integral integrity
  omega sigma gamma theta kappa epsilon omni omnia unica unico unity uniti unita trinity trident triton tribeca metro metropolis urbana urbano civitas communitas concordia harmonia harmony
  arcadia avalon camelot eden elysium elysian utopia valhalla shangri zen karma nirvana satori sakura kaizen ikigai hana mizu
  aventura odessa sonoma sonora napa malibu miami orlando tampa sarasota naples pasadena ventura monterey carmel laguna catalina coronado encinitas scottsdale tempe tucson phoenix denver aspen vail boise
  austin dallas houston laredo savannah augusta macon atlanta memphis nashville detroit chicago peoria omaha tulsa topeka wichita seattle tacoma spokane portland eugene brooklyn queens bronx manhattan hoboken
  london paris roma milano milan venezia venice verona firenze torino siena toscana tuscany sicilia capri amalfi madrid barcelona sevilla seville valencia ibiza marbella lisboa lisbon porto berlin munich vienna wien
  zurich geneva geneve oslo bergen helsinki dublin galway cork kerry kyoto osaka tokyo bangkok phuket hanoi saigon manila mumbai delhi goa bombay cairo havana cancun tulum bogota lima quito rio bahia toronto montreal
  esprit etoile lumiere soleil maison jardin belle beau bijou avenir savoir voyage atelier amour coeur chateau petit petite grand grande noir rouge blanc bleu vert monde nouveau nouvelle
  yara lara mara tara zara kira mira nadia sonia tania leila layla aisha amira yasmin jasmin anya katya sasha misha natasha svetlana olga ingrid freya astrid bjorn sven lars
`.trim().split(/\s+/));

const MIN_LETTERS = 4;
// Only the .com is taken: a young website on zorbly.ai says nothing about an
// older company called Zorbly. The others show whether the name has a second owner.
const ENDINGS = ['com', 'io', 'co', 'ai', 'net', 'org'];

/** How a word sounds: "kinetik" and "kinetic", "zwift" and "swift" are the same. */
const sound = (word) => word.replace(/ph/g, 'f').replace(/ck|[kq]/g, 'c').replace(/z/g, 's').replace(/y/g, 'i').replace(/(.)\1/g, '$1');

/** English words and names (commonWords.txt.br, from the free list web2), read when the first brand is looked for. */
let words = null;
let sounds = null;
function commonWords() {
  if (!words) {
    const file = path.join(__dirname, 'commonWords.txt.br');
    words = new Set(zlib.brotliDecompressSync(fs.readFileSync(file)).toString('utf8').split('\n'));
    sounds = new Set([...words].filter((w) => w.length > 4).map(sound));
  }
  return words;
}

// Words of businesses that exist once in every town, and of names that only describe.
const TRADE = new Set(`
  dental dentist dentistry dentists ortho orthodontics endodontics law lawyer lawyers attorney attorneys legal firm llp pllc clinic clinics medical medicine med health healthcare
  wellness care chiropractic chiro physio therapy rehab spa salon barber beauty hair nails skin derm dermatology vet veterinary pet pets animal hospital pharmacy optical vision eye
  plumbing plumber plumbers roofing roofer roofers hvac heating cooling electric electrical electrician electricians construction builders building contractors remodeling
  landscaping lawn garden gardens cleaning cleaners maids moving movers storage towing auto autos automotive motors tire tires collision garage pest solar pool pools painting flooring fence windows doors
  realty realtor realtors realestate estate homes home house housing property properties rentals apartments mortgage lending loans insurance agency financial finance capital wealth advisors
  accounting accountants tax bookkeeping cpa consulting consultants partners group associates solutions services systems technologies technology tech digital media marketing creative design studio studios
  restaurant grill cafe coffee bakery sushi ramen noodle burger burgers tacos taqueria pizza pizzeria kitchen bistro bar pub tavern foods food catering brewery hotel hotels inn resort resorts travel tours fitness gym yoga academy school schools
  college institute center centre foundation church international global national american united usa online shop store market boutique jewelers jewelry florist flowers photography events
  seo web data cloud labs lab analytics agency ai app apps company co and the of for to my your best top pro plus first new city county north south east west central
`.trim().split(/\s+/));

// Family names: a firm, a shop and a bakery can all be called "Rossi".
const FAMILY_NAMES = new Set(`
  nguyen tran pham garcia rodriguez martinez hernandez lopez gonzalez gonzales perez sanchez ramirez torres rivera flores gomez diaz reyes morales cruz ortiz gutierrez chavez ramos ruiz mendoza alvarez castillo romero montero vargas
  rossi russo ferrari esposito bianchi romano colombo ricci marino greco bruno gallo conti costa giordano mancini rizzo lombardi moretti fontana castello santoro mariani rinaldi caruso ferrara galli martini leone longo gentile martinelli vitale
  silva santos ferreira pereira oliveira rodrigues almeida patel singh kumar sharma gupta shah khan ahmed hussain chen wang zhang yang huang zhao choi jung tanaka suzuki nakamura kobayashi watanabe yamamoto
  mueller muller schmidt schneider fischer weber meyer wagner becker schulz koch bauer richter klein wolf schroeder schwarz braun kruger lange dubois moreau laurent lefebvre leroy roux fournier girard bonnet dupont fontaine rousseau
  murphy kelly sullivan walsh oconnor obrien ryan kennedy mccarthy gallagher doherty campbell mackenzie mckenzie macdonald mcdonald murray stewart hughes edwards collins rogers reed morris ortega nelson adams
`.trim().split(/\s+/));
// Kensington, Rosenberg, Anderson: places and families, so many companies.
const PLACE_OR_FAMILY = /(?:ington|ingham|shire|ville|burgh?|berg|feld|stein|worth|field|hurst|bridge|borough|sson|sen|mann|ford|ham|wood|ley|son|ton)$/;

function isCommon(word) {
  if (TRADE.has(word) || SHARED_NAMES.has(word) || FAMILY_NAMES.has(word) || PLACE_OR_FAMILY.test(word) || /^\d+$/.test(word)) return true;
  const all = commonWords();
  if (all.has(word)) return true;
  // The list has no plurals and few other forms.
  for (const [ending, instead] of [['ies', 'y'], ['es', ''], ['s', ''], ['ed', ''], ['ed', 'e'], ['ing', ''], ['ing', 'e'], ['er', ''], ['er', 'e'], ['ers', ''], ['ers', 'e'], ['ly', '']]) {
    if (word.endsWith(ending) && word.length - ending.length >= 3 && all.has(word.slice(0, -ending.length) + instead)) return true;
  }
  return false;
}

/** A common word written another way or with another ending: "Kinetik", "Luminar" (luminary), "Centrica". */
function isNearCommon(word) {
  if (word.length < 5) return false;
  const all = commonWords();
  if (sounds.has(sound(word)) || ['y', 'e', 'a', 'o', 'us', 'um', 'ic', 'al'].some((ending) => all.has(word + ending))) return true;
  return ['ia', 'io', 'ica', 'iva', 'us', 'is', 'um', 'a', 'o', 'i'].some((ending) => word.endsWith(ending) && word.length - ending.length >= 5 && all.has(word.slice(0, -ending.length)));
}

/** The ways to read a word as two: [['bright', 'smile']]. */
const splits = (word) => Array.from({ length: Math.max(0, word.length - 5) }, (_, i) => [word.slice(0, i + 3), word.slice(i + 3)]);
// The list has odd words of three letters ("iva"), so of those only the ones that people put in a name.
const SHORT = new Set(`
  red sky oak big sun sea ice fox bee owl bay key day art max air pay get app box bit hub pop tea pet one two ten top new pro web net eco bio geo tri uni gym spa law car cab bus van jet fly run fit buy win job
  man boy kid cat dog cow pig hen ant egg pie jam nut ash elm fir ivy dew gem hot dry wet raw old joy zen ace all you our the and for map log tax fun toy bed bar pub inn
`.trim().split(/\s+/));
/** "brightsmile": two common words in one. */
const isCompound = (word) => splits(word).some((two) => two.every((w) => (w.length > 3 ? isCommon(w) : SHORT.has(w) || TRADE.has(w))));

function isDistinct(name) {
  const list = brandWords(name);
  const key = list.join('');
  if (key.length < MIN_LETTERS || key.length > 40 || list.length > 4 || !/^[a-z0-9]+$/.test(key)) return false;
  // A shop or a practice carries the name of its owner: many share it.
  if (list.length > 1 && list.some((w) => TRADE.has(w) && !['and', 'the', 'of', 'for', 'to', 'my', 'pro', 'plus'].includes(w))) return false;
  // "SilverLine", "GreenLeaf": two common words are found by anybody.
  return !isCommon(key) && list.some((w) => w.length >= 3 && !isCommon(w) && !isNearCommon(w) && !isCompound(w));
}

/** The parts of a page title that can be a name. */
const titleParts = (title) => title.split(/\s[-\u2013\u2014]+\s|[|:,\u00b7\u2022\u00bb\u00ab]+/).map((p) => p.trim()).filter(Boolean);

/** Does the page call itself exactly by this name? A page titled "example.ai" is a shell that says nothing. */
function saysName(home, key) {
  if (!home.title || siteInName(home.title)) return false;
  return [...home.names, ...titleParts(home.title)].some((text) => brandKey(text) === key);
}

/** Is it a website of its own with this name in the address? Then the name has more than one owner. */
const isOther = (home, asked, com) => home.ok && !home.parked && home.site === asked && home.site !== com.site
  && !!home.title && !siteInName(home.title) && home.title !== com.title;

/**
 * "Peec AI" on peec.ai. The whole name is in the address, so its first part may
 * not be a common word, but nothing else has to be asked.
 */
async function aiSite(name, { fetchUrl }) {
  const words = brandWords(name);
  if (words.length < 2 || words[words.length - 1] !== 'ai' || !isDistinct(words.slice(0, -1).join(' '))) return null;
  const first = words.slice(0, -1).join('');
  const home = await readHome(`${first}.ai`, { fetchUrl });
  const says = home.ok && !home.parked && home.site === `${first}.ai` && (saysName(home, first) || saysName(home, `${first}ai`));
  return says ? home.site : null;
}

async function findBrandSite(name, { fetchUrl } = {}) {
  const none = (sure = true) => ({ domain: null, sure });
  const key = brandKey(name);
  const known = knownSite(key);
  if (known) return { domain: known, sure: true };
  const own = await aiSite(name, { fetchUrl });
  if (own) return { domain: own, sure: true };
  if (!isDistinct(name)) return none();

  const asked = ENDINGS.map((ending) => `${key}.${ending}`);
  const [com, ...others] = await Promise.all(asked.map((site) => readHome(site, { fetchUrl })));
  // The .com of a big brand often leads to the website of the visitor's country.
  const accepted = com.ok && !com.parked && !!com.site && labelOf(com.site) === key && saysName(com, key);
  if (!accepted) return none(com.ok || com.unused || com.blocked);
  if (others.some((h, i) => isOther(h, asked[i + 1], com))) return none();
  return { domain: asked[0], sure: true };
}

module.exports = { findBrandSite, isDistinct, isCommon, isCompound, titleParts, saysName };

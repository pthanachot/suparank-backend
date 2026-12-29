'use strict';

/**
 * Brands that everybody means the same company by, although the name is a
 * common word, very short, or not the name of the website. For these the
 * check of a home page would say "not certain" (brandSite.js). Only names
 * without a second well-known owner belong here: no "Delta", no "Apollo".
 * The key is the cleaned name (domains.brandKey).
 *
 * Many big websites refuse every bot, so this list is the only way to them.
 * Before you add a name, open the website: is it this company, and does its
 * icon show this brand? (Hotjar shows its parent, so it is not here.)
 */
const SAME = `
  pipedrive omnisend birdeye treatwell dialpad mindbody trugreen sunrun allbirds bankrate basecamp clickup everlane filevine jetblue lawmatics mycase practicepanther salesloft smartsheet smokeball sweetgreen taskrabbit zoominfo
  accenture activecampaign adidas adobe adyen agoda airbnb airtable albertsons allstate amazon amd americanexpress angi apple asana aspendental audi bankofamerica bestbuy
  blackrock calendly chewy comcast convertkit deloitte freshbooks goldmansachs grammarly hellofresh housecallpro instacart invisalign klaviyo kohls kpmg kroger lululemon
  macys marketmuse mckinsey morganstanley netsuite nordstrom oatly orangetheory pandadoc panerabread patagonia paychex pwc revolut rotorooter sephora simplisafe skyscanner sugarcrm surferseo
  talkspace terminix traderjoes verizon vrbo wayfair wealthfront xero xfinity zendesk zocdoc zumba
  bmw buffer campaignmonitor canva capitalone capterra chase chatgpt chipotle constantcontact costco cvs dell dhl disneyplus docusign
  doordash dropbox etsy expedia facebook fedex fidelity figma forbes ford g2 gap geico glassdoor gusto hilton homedepot honda
  hootsuite hp hubspot hulu hyatt ibm ikea indeed instagram intel intercom intuit kia legalzoom lenovo lg libertymutual linkedin lowes lyft
  mailchimp marriott mastercard mcdonalds microsoft monday moz nerdwallet netflix nike notion nvidia oracle paypal pinterest pizzahut
  progressive puma quora reddit redfin rippling robinhood salesforce samsung sap semrush servicetitan shopify slack sony spotify
  sproutsocial squarespace starbucks statefarm stripe subway tacobell target tesla thumbtack tiktok toyota trello tripadvisor trulia
  trustpilot uber ubereats ups usps vanguard venmo visa walgreens walmart warbyparker wellsfargo wix yelp youtube zillow zoom

  mailerlite insightly getresponse webflow shopware bigcommerce woocommerce moosend ecwid gorgias yotpo shipstation shipbob twilio sendgrid mailgun mixpanel optimizely typeform surveymonkey jotform
  evernote todoist wrike github gitlab atlassian datadog databricks mongodb cloudflare digitalocean godaddy namecheap bluehost siteground hostgator hostinger dreamhost wpengine kinsta
  ahrefs spyfu serpstat similarweb brightedge yoast rankmath brightlocal freshworks freshdesk zoho workday bamboohr paycom paylocity trinet justworks deel quickbooks
  sofi lendingtree creditkarma experian equifax transunion usbank etrade coinbase binance klarna betterment payoneer worldpay usaa metlife aflac cigna aetna humana policygenius
  healthline webmd goodrx teladoc noom weightwatchers betterhelp gymshark fabletics underarmour newbalance reebok asics hoka lacoste uniqlo zara asos shein skims bombas rothys glossier loreal cerave
  westelm potterybarn crateandbarrel tempurpedic sleepnumber saatva brooklinen dyson bosch whirlpool kitchenaid kohler
  kayak trivago hostelworld priceline orbitz travelocity hertz avis turo zipcar sixt ryanair easyjet emirates lufthansa qatarairways britishairways royalcaribbean fourseasons ritzcarlton bestwestern vacasa
  grubhub blueapron homechef kfc wendys popeyes papajohns littlecaesars fiveguys shakeshack samsclub petco petsmart barkbox autozone carmax carvana cargurus acehardware
  opendoor coldwellbanker century21 remax rocketmortgage avvo findlaw justia nolo rocketlawyer deltadental henryschein straumann colgate listerine
  mrrooter servpro stanleysteemer merrymaids mollymaid orkin vivint udemy skillshare duolingo masterclass codecademy openai midjourney writesonic anthropic vimeo roku ringcentral vonage nextiva webex
  chevrolet hyundai subaru lexus porsche jeep asus acer philips panasonic garmin gopro bose sonos logitech nintendo playstation xbox vagaro
  thinkific teachable leadpages unbounce clickfunnels shopee lazada remitly personio cultureamp madewell aritzia anthropologie birkenstock trupanion zwift urbanoutfitters oldnavy bananarepublic vistaprint shutterstock shutterfly
  surfshark nordvpn expressvpn protonvpn dashlane lastpass bitwarden 1password mcafee malwarebytes kaspersky bitdefender expensify brex truist hsbc santander barclays valuepenguin thezebra insurify selectquote
  homeadvisor leaffilter renewalbyandersen pella rheem trane generac enphase getyourguide viator flixbus amtrak opentable resy momondo
  everyplate dinnerly greenchef purplecarrot sunbasket butcherbox thrivemarket misfitsmarket dollarshaveclub trustandwill lawdepot
  goodyear bridgestone jiffylube meineke pepboys discounttire apartmentlist planetfitness anytimefitness goldsgym crossfit classpass
  thefarmersdog bluebuffalo royalcanin purina iams chegg quizlet rosettastone babbel preply italki cetaphil neutrogena olay maccosmetics esteelauder clinique theordinary drunkelephant supergoop
  anker irobot sharkninja cuisinart breville keurig nespresso vitamix traeger hydroflask thenorthface arcteryx llbean rei cabelas dickssportinggoods footlocker nordstromrack tjmaxx jcpenney bloomingdales qvc overstock ruggable castlery lovesac
  google liveperson lusha crunchbase pitchbook statista gartner forrester nielsen
`.trim().split(/\s+/);

const OTHER = {
  aircall: 'aircall.io',
  americanairlines: 'aa.com',
  bainandcompany: 'bain.com',
  bassproshops: 'basspro.com',
  bcg: 'bcg.com',
  bitbucket: 'bitbucket.org',
  bluecrossblueshield: 'bcbs.com',
  booking: 'booking.com',
  bostonconsultinggroup: 'bcg.com',
  brightwheel: 'mybrightwheel.com',
  burgerking: 'bk.com',
  charlesschwab: 'schwab.com',
  chickfila: 'chick-fil-a.com',
  citi: 'citi.com',
  citibank: 'citi.com',
  clevelandclinic: 'clevelandclinic.org',
  coursera: 'coursera.org',
  deltaairlines: 'delta.com',
  dominos: 'dominos.com',
  dominospizza: 'dominos.com',
  dunkin: 'dunkindonuts.com',
  edx: 'edx.org',
  ehealth: 'ehealthinsurance.com',
  ernstandyoung: 'ey.com',
  ey: 'ey.com',
  freshsales: 'freshworks.com',
  handm: 'hm.com', // H&M
  handrblock: 'hrblock.com', // H&R Block
  hims: 'hims.com',
  himsandhers: 'hims.com',
  hrblock: 'hrblock.com',
  huggingface: 'huggingface.co',
  innoutburger: 'in-n-out.com',
  jobber: 'getjobber.com',
  kellerwilliams: 'kw.com',
  khanacademy: 'khanacademy.org',
  levis: 'levi.com',
  mayoclinic: 'mayoclinic.org',
  mercedesbenz: 'mercedes-benz.com',
  northface: 'thenorthface.com',
  nubank: 'nubank.com.br',
  oralb: 'oralb.com',
  oura: 'ouraring.com',
  ouraring: 'ouraring.com',
  panera: 'panerabread.com',
  perplexity: 'perplexity.ai',
  pnc: 'pnc.com',
  pncbank: 'pnc.com',
  roomba: 'irobot.com',
  screamingfrog: 'screamingfrog.co.uk',
  sendinblue: 'brevo.com', // its new name
  singaporeairlines: 'singaporeair.com',
  southwestairlines: 'southwest.com',
  square: 'squareup.com',
  tmobile: 't-mobile.com',
  thehomedepot: 'homedepot.com',
  trainline: 'thetrainline.com',
  twitch: 'twitch.tv',
  ultabeauty: 'ulta.com',
  unitedairlines: 'united.com',
  unitedhealthcare: 'uhc.com',
  volkswagen: 'vw.com',
  vuori: 'vuoriclothing.com',
  vw: 'vw.com',
  wholefoods: 'wholefoodsmarket.com',
  wholefoodsmarket: 'wholefoodsmarket.com',
  wikipedia: 'wikipedia.org',
  wordpress: 'wordpress.org',
};

const KNOWN = new Map([...SAME.map((name) => [name, `${name}.com`]), ...Object.entries(OTHER)]);

module.exports = { knownSite: (key) => KNOWN.get(key) || null, KNOWN };

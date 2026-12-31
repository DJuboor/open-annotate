/**
 * Other everyday words for the things that public datasets label, so that somebody who types what
 * they see finds the class, whatever the dataset calls it: COCO, Open Images, LVIS, Pascal VOC.
 * The words of a line mean the same.
 */
const SAME = `
  person, human, people, pedestrian
  human body, body
  human face, face
  human hair, hair
  human hand, hand
  human head, head
  human arm, arm
  human leg, leg
  human foot, foot
  human eye, eye
  human ear, ear
  human nose, nose
  human mouth, mouth, lips
  boy, child, kid
  girl, child, kid
  bicycle, bike, cycle
  stationary bicycle, exercise bike
  bicycle wheel, bike wheel
  bicycle helmet, bike helmet
  car, automobile, auto
  motorcycle, motorbike
  motor scooter, scooter, moped, vespa
  dirt bike, motocross bike
  airplane, aeroplane, plane, aircraft, jet
  jet plane, airplane, plane
  fighter jet, plane, fighter
  bus, coach
  truck, lorry
  pickup truck, ute
  trailer truck, semi, articulated lorry
  garbage truck, bin lorry, trash truck
  fire engine, fire truck
  passenger car, train car, railway carriage
  railcar, train car, wagon
  boat, ship, vessel
  ship, boat, vessel
  taxi, cab
  cab, taxi
  camper, motorhome, rv, caravan
  minivan, van, people carrier
  limousine, limo
  police cruiser, police car
  vehicle registration plate, license plate, number plate
  license plate, number plate, registration plate
  baby buggy, stroller, pram, pushchair
  stroller, pram, pushchair, baby buggy
  traffic light, stoplight, signal, traffic signal
  traffic sign, road sign, street sign
  street sign, road sign
  streetlight, street lamp, lamp post
  lamppost, street lamp, streetlight
  fire hydrant, hydrant
  fireplug, fire hydrant, hydrant
  trash can, garbage can, rubbish bin, dustbin, waste bin
  waste container, trash can, garbage can, rubbish bin, dustbin
  dumpster, skip, trash container
  mailbox, letterbox, post box
  postbox, mailbox, letterbox
  cat, kitty
  dog, hound
  cow, cattle, ox, bull
  cattle, cow, ox, bull
  sheep, lamb
  hog, pig, swine
  pig, hog, swine
  domestic ass, donkey
  donkey, ass
  rabbit, bunny, hare
  rhinoceros, rhino
  hippopotamus, hippo
  giant panda, panda bear
  gull, seagull
  ladybug, ladybird
  cock, rooster
  chicken, hen
  alligator, crocodile
  cougar, puma, mountain lion
  crawfish, crayfish
  prawn, shrimp
  shrimp, prawn
  backpack, rucksack, knapsack
  handbag, purse, bag
  suitcase, luggage, baggage, trolley case
  duffel bag, sports bag
  wallet, billfold
  tie, necktie
  necktie, tie
  umbrella, brolly
  parasol, sunshade
  glasses, spectacles, eyeglasses
  spectacles, glasses, eyeglasses
  sunglasses, shades
  trousers, pants
  jeans, denim, pants
  jean, jeans, denim
  short pants, shorts
  sweater, jumper, pullover
  sweatshirt, hoodie, jumper
  shirt, t-shirt, tee
  footwear, shoes
  shoe, sneaker, trainer
  roller skates, inline skates
  swimwear, swimsuit, bathing suit, bikini
  swimsuit, bathing suit, bikini
  brassiere, bra
  underwear, underpants, knickers
  pajamas, pyjamas
  tights, stockings
  pantyhose, tights, stockings
  bow-tie, bowtie
  baseball cap, cap
  cosmetics, makeup
  diaper, nappy
  pacifier, dummy
  frisbee, flying disc
  sports ball, ball, football, soccer ball, basketball, tennis ball
  soccer ball, football
  football, soccer ball
  baseball glove, mitt
  tennis racket, tennis racquet
  racket, racquet
  table tennis racket, ping pong paddle, bat
  skis, ski
  surfboard, board
  gondola, cable car
  wine glass, goblet, stemware
  wineglass, wine glass, goblet
  cup, mug
  mug, cup
  glass, tumbler, drinking glass
  plate, dish
  bowl, dish
  tableware, dishes, crockery
  frying pan, skillet
  tap, faucet
  faucet, tap
  napkin, serviette
  donut, doughnut
  doughnut, donut
  hot dog, hotdog, sausage
  french fries, chips, fries
  crisp, potato chip
  cookie, biscuit
  eggplant, aubergine
  zucchini, courgette
  bell pepper, capsicum, paprika
  edible corn, sweetcorn, maize
  cantaloup, cantaloupe, melon
  icecream, ice cream
  popsicle, ice lolly
  pop, soda, soft drink, lemonade
  orange, mandarin, tangerine
  beef, steak
  chair, seat
  couch, sofa, settee
  sofa, couch, settee
  studio couch, sofa, settee
  loveseat, sofa, couch
  sofa bed, couch, futon
  potted plant, houseplant, plant pot
  pottedplant, potted plant, houseplant
  houseplant, potted plant
  flowerpot, plant pot
  dining table, table
  diningtable, dining table, table
  kitchen & dining room table, dining table
  chest of drawers, dresser, commode
  cupboard, cabinet
  cabinetry, cabinet, cupboard
  closet, wardrobe
  wardrobe, closet
  bookcase, bookshelf
  shelf, rack
  infant bed, crib, cot
  crib, cot, infant bed
  curtain, drapes
  toilet, wc, loo, lavatory
  toilet tissue, toilet paper
  sink, washbasin, basin
  washbasin, sink, basin
  bathtub, bath, tub
  tv, television, telly, screen
  television, tv, telly
  television set, tv, telly
  tvmonitor, tv, television, monitor, screen
  computer monitor, screen, display
  monitor, screen, display, computer monitor
  laptop, notebook, computer
  laptop computer, laptop, notebook
  mouse, computer mouse
  keyboard, computer keyboard
  computer keyboard, keyboard
  remote, remote control
  remote control, remote, tv remote
  cell phone, mobile phone, mobile, smartphone, telephone, cellphone
  mobile phone, cell phone, cellphone, smartphone, telephone
  cellular telephone, cell phone, mobile phone, smartphone, cellphone
  telephone, phone, landline
  earphone, headphones, earbuds
  headset, headphones
  loudspeaker, speaker
  flashlight, torch
  lightbulb, light bulb, bulb
  microwave, microwave oven
  oven, stove, cooker
  stove, cooker, oven, hob
  gas stove, cooker, hob
  refrigerator, fridge, freezer
  washing machine, washer
  automatic washer, washing machine
  vacuum cleaner, hoover
  hair drier, hairdryer, blow dryer
  hair dryer, hairdryer, blow dryer
  wall socket, power outlet, plug socket
  scissors, shears
  wrench, spanner
  eraser, rubber
  tape, adhesive tape, sellotape
  band aid, plaster, bandage
  teddy bear, teddy, stuffed animal, soft toy, plush
  gun, pistol, firearm
  pistol, handgun, gun
  gravestone, headstone, tombstone
  elevator, lift
  stairs, staircase, steps
  office building, skyscraper
  sidewalk, pavement, footpath
  road, street
`;

const plain = (name: string): string =>
  name
    .toLowerCase()
    .replace(/\(.*?\)/g, " ")
    .replace(/[_\s]+/g, " ")
    .trim();

const known = new Map(
  SAME.trim()
    .split("\n")
    .map((line) => {
      const [name, ...others] = line.trim().split(", ");
      return [name!, others] as const;
    }),
);

/**
 * The other word for a thing that begins like what was typed: "sofa" for "couch" and "sof". Nothing
 * when the name itself has what was typed.
 */
export function otherWordFor(name: string, typed: string): string | undefined {
  const words = plain(typed).split(" ");
  const own = plain(name);
  if (words.join("").length < 2 || words.every((w) => own.includes(w))) return;
  return known
    .get(own)
    ?.find((other) => words.every((w) => other.split(" ").some((part) => part.startsWith(w))));
}

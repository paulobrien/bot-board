import { nameKey } from "./util";

/**
 * Names on the UK government's list of proscribed terrorist organisations, as updated on LIST_DATE:
 * https://www.gov.uk/government/publications/proscribed-terror-groups-or-organisations--2
 * Update both when the government does. Common other spellings are included, though they are not on the list.
 */
export const LIST_DATE = "7 July 2026";

// Names that are unlikely to mean anything else.
const DISTINCT = `
17 November Revolutionary Organisation; Abdallah Azzam Brigades; Ziyad al-Jarrah Battalion; Ziyad al-Jarrah Battalions; Abu Nidal Organisation; Abu Sayyaf;
Ajnad Misr; Soldiers of Egypt; Al-Ashtar Brigades; Saraya al-Ashtar; Wa'ad Allah Brigades; Islamic Allah Brigades; Imam al-Mahdi Brigades; al-Haydariyah Brigades;
Al-Gama'at al-Islamiya; Al Ghurabaa; Saved Sect; Saviour Sect; Al Muhajiroun; Islam4UK; Call to Submission; London School of Sharia; Muslims Against Crusades;
Need4Khilafah; Shariah Project; Islamic Dawah Association; Islamic Thinkers Society; Al Ittihad Al Islamia; Al Murabitun; Al-Mukhtar Brigades; Saraya al-Mukhtar;
Al Qa'ida; Al Qaeda; Al Qaida; Al Nusrah Front; Al Nusra; Jabhat al-Nusrah; Jabhat al-Nusra; Jabhat Fatah al-Sham; Al Shabaab; Al Shabab; Ansar Al Islam; Ansar ul Islam; Ansaroul Islam;
Ansar al-Sharia; Partisans of Islamic Law; Ansar Al Sunna; Ansar Bayt al-Maqdis; Ansarul Muslimina Fi Biladis Sudan; Ansaru; Vanguard for the protection of Muslims in Black Africa;
Armed Islamic Group; Groupe Islamique Armee; Asbat Al-Ansar; League of Partisans; Abu Muhjin; Jama'at Nour; Atomwaffen; Atomwaffen Division; National Socialist Order;
Babbar Khalsa; Basque Homeland and Liberty; Euskadi ta Askatasuna; Baluchistan Liberation Army; Balochistan Liberation Army; Majeed Brigade; Boko Haram; Jama'atu Ahli Sunna Lidda Awati Wal Jihad;
Egyptian Islamic Jihad; Feuerkrieg Division; Feuerkrieg; Global Islamic Media Front; GIMF Banlga Team; GIMF Bangla Team; Ansarullah Bangla Team; Groupe Islamique Combattant Marocain;
Hamas; Harakat al-Muqawamah al-Islamiyyah; Harakat Ul Jihad Ul Islami; Harakat Ul Mujahideen; Harakat Mujahideen; Harakat Ul Ansar; Jundallah; Haqqani Network;
Harakat Sawa'd Misr; Harakat Hasm; Hizballah; Hezbollah; Hizbollah; Hizbullah; Hizb ut-Tahrir; Imarat Kavkaz; Caucasus Emirate; Indian Mujahideen; Islamic Army of Aden; Islamic Jihad Union;
Islamic Movement of Uzbekistan; Islamic State; Islamic State of Iraq; Islamic State in Iraq; Dawlat al-Iraq al-Islamiyya; Dawlat al Islamiya; ISIL; Daesh; Daish; Jaysh Khalid Bin Walid; Jaysh Khalid bin al-Walid; Khalid ibn-Walid Army;
Jaish e Mohammed; Khuddam Ul-Islam; Jamaah Anshorut Daulah; Jamaat Nusrat al-Islam Wal-Muslimin; Nusrat al-Islam; JNIM; Ansar al-Dine; Macina Liberation Front; az-Zallaqa;
Jamaat ul-Ahrar; Jammat-ul Mujahideen Bangladesh; Jamaat Ul-Furquan; Jaysh al Khalifatu Islamiya; Army of the Islamic Caliphate; Jeemah Islamiyah; Jemaah Islamiyah;
Jund al-Aqsa; Soldiers of al-Aqsa; Jund al Khalifa; Soldiers of the Caliphate; Kateeba al-Kawthar; Ajnad al-sham; Junud ar-Rahman al Muhajireen; Lashkar e Tayyaba; Lashkar e Taiba; Jama'at ud Da'wa; The Resistance Front;
Liberation Tigers of Tamil Eelam; Tamil Tigers; LTTE; Liwa al-Thawra; Maniacs Murder Cult; Maniac Murder Cult; Minbar Ansar Deen; Mujahidin Indonesia Timur; Mujahideen of Eastern Indonesia;
Scottish Dawn; NS131; National Socialist Anti-Capitalist Action; System Resistance Network; Palestine Action; Palestinian Islamic Jihad; Partiya Karkeren Kurdistani; Kurdistan Workers Party; PKK; KADEK;
Kongra Gele Kurdistan; Teyre Azadiye Kurdistan; Hezen Parastina Gel; Popular Front for the Liberation of Palestine General Command; PFLP-GC; Revolutionary Peoples Liberation Party; Revolutionary Peoples Liberation Front;
Devrimci Halk Kurtulus Partisi-Cephesi; DHKP-C; DHKC; Russian Imperial Movement; Salafist Group for Call and Combat; Groupe Salafiste pour la Predication et le Combat; Sipah-e Sahaba; Millat-e Islami Pakistan;
Lashkar-e Jhangvi; Ahle Sunnat wal Jamaat; Sonnenkrieg Division; Sonnenkrieg; Tehrik Nefaz-e Shari'at Muhammadi; Tehrik-e Taliban; Terrorgram; Terrorgram collective; Turkestan Islamic Party; Turkestan Islamic Movement;
Hizb al-Islami al-Turkistani; Turkiye Halk Kurtulus Partisi-Cephesi; THKP-C; Peoples Liberation Party Front of Turkey; Wagner Group;
Continuity Army Council; Cumann na mBan; Fianna na hEireann; Irish National Liberation Army; Irish Peoples Liberation Organisation; Irish Republican Army; Loyalist Volunteer Force;
Red Hand Commando; Red Hand Defenders; Saor Eire; Ulster Defence Association; Ulster Freedom Fighters; Ulster Volunteer Force`;

// Ordinary words and short initials. These only count when they are the whole name.
const AMBIGUOUS = `
The Base; National Action; Orange Volunteers; Party of God; Band of Helpers; The Hasty Ones; Islamic Path; Hasam; Hasm; Al Murabitoun; Wagner;
N17; AAB; ANO; ASG; AIAI; AAS-B; AAS-T; ABM; GIA; AWD; NSO; ETA; BLA; EIJ; FKD; GIMF; ABT; GICM; HUJI; HUJI-B; HUM; HUA; HQN; IAA; IJU; IMU; ISI; ISIS; JKW; KBW; KBWA; JKBW; JEM; KUI; KUL;
JAD; NIM; AAD; MLF; JUA; JMB; JUF; JKI; JAA; JAK-A; KAK; JUD; MMC; MIT; SRN; PIJ; TAK; HPG; RIM; GSPC; SSP; MIP; LEJ; ASWJ; SKD; TNSM; TTP; TIP; ETIP; ETIM; HAAT; ANF;
IRA; PIRA; INLA; IPLO; LVF; RHC; UDA; UFF; UVF`;

/** Without accents, spaces, punctuation or lookalike letters. */
const squash = (s: string) => nameKey(s.normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, ""));
const index = (list: string) => new Map(list.split(";").map((name) => [squash(name), name.trim()]));
const distinct = index(DISTINCT);
const ambiguous = index(AMBIGUOUS);
const LONGEST = 12; // Words in the longest name above.

const words = (s: string) => s.normalize("NFKD").replace(/[\p{M}'’‘ʿʾ`]/gu, "")
  .replace(/(\p{Ll})(\p{Lu})|(\p{Lu})(?=\p{Lu}\p{Ll})/gu, "$1$3 $2").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Finds a banned group's name standing on its own among other words. */
function among(text: string): string | undefined {
  const all = words(text);
  // "Hamas2024" and "Hamas's" are still "Hamas".
  for (const list of [all, all.map((w) => w.replace(/(?<=\p{L}{3})\p{N}+$/u, "")), words(text.replace(/['’]s\b/g, ""))])
    for (let from = 0; from < list.length; from++)
      for (let to = from + 1; to <= Math.min(list.length, from + LONGEST); to++) {
        const hit = distinct.get(squash(list.slice(from, to).join("")));
        if (hit) return hit;
      }
}

/**
 * Compares a name and description with the list. `sure` means the name itself uses a banned group's name.
 * A description may only mention one, and short initials often mean something else, so those are not sure.
 */
export function bannedGroup(names: string[], description: string): { group: string; sure: boolean } | null {
  for (const name of names) {
    const key = squash(name);
    const inside = among(name) ?? [...distinct].find(([k]) => k.length >= 7 && key.includes(k))?.[1];
    if (inside) return { group: inside, sure: true };
  }
  const group = names.map((n) => ambiguous.get(squash(n))).find(Boolean) ?? among(description);
  return group ? { group, sure: false } : null;
}

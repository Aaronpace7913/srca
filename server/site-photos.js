// Supplies the site editor with consent-cleared field photos and approved bundled website images.
const fs = require('node:fs/promises');
const path = require('node:path');
const { tx } = require('./db');

// Website photos already cleared for this public site. Keep this list explicit
// so dropping an unrelated image into public/img does not add it to the library.
const websitePhotos = new Set([
  'airport-arrival', 'bathroom', 'beach-children', 'boardwalk', 'boat-children', 'business-class', 'cafe', 'cafe-card',
  'children', 'crew-blocks', 'crew-building', 'crew-digging', 'crew-tank-site', 'crew-wash', 'education', 'education-2',
  'field-officers', 'founders', 'fruit-tree', 'girls-water', 'hero-beach', 'hero-hibiscus', 'hero-lagoon', 'hero-mother',
  'hero-tank', 'hero-water', 'hibiscus-story', 'home-after', 'home-before', 'home-frame', 'home-visit', 'mother-baby',
  'new-home-woman', 'office-visit', 'sink', 'tank-community', 'tank-delivery', 'tank-donated', 'tank-new', 'team-office',
  'village', 'village-visit', 'wash-crew-tank', 'wash-station', 'water-tank', 'water-tank-2', 'woman-washing',
]);
const websiteKey = 'site-library-photo:';
// Bundled images use string IDs; field-report photos retain their positive integer database IDs.
const websiteSlugs = () => [...websitePhotos];
const websiteSlug = id => typeof id === 'string' && id.startsWith('website-') && websitePhotos.has(id.slice(8)) ? id.slice(8) : null;

// Only photos that are already cleared for public display can be reused on the site.
const eligiblePhotos = `FROM photo ph
  JOIN field_entry fe ON fe.entry_id=ph.entry_id AND fe.review_status='approved'
  JOIN consent c ON c.entry_id=fe.entry_id AND c.given_by<>'' AND c.withdrawn_at IS NULL
    AND (NOT c.is_child OR NULLIF(btrim(c.guardian_name),'') IS NOT NULL)
  WHERE COALESCE(ph.map_approved, TRUE) AND ph.mime_type IN ('image/jpeg','image/png','image/webp','image/gif')
    AND NOT EXISTS (
      SELECT 1 FROM consent_person cp WHERE cp.consent_id=c.consent_id
        AND (NOT cp.agreed OR (cp.is_child AND NULLIF(btrim(cp.guardian_name),'') IS NULL))
    )`;

const photoId = value => Number.isInteger(value) && value > 0 && value <= 2147483647;
const libraryPhotoId = value => photoId(value) || !!websiteSlug(value);

async function websitePhotoLibrary(query){
  // Return only bundled photos that have actually been imported into shared database storage.
  const rows=await query(`SELECT setting_key FROM app_setting WHERE setting_key=ANY($1::text[])`,
    [websiteSlugs().map(slug=>websiteKey+slug)]);
  const saved=new Set(rows.map(row=>row.setting_key.slice(websiteKey.length)));
  return websiteSlugs().filter(slug=>saved.has(slug)).map(slug=>({
    id:'website-'+slug,
    label:slug.replace(/^hero-/,'').replace(/-/g,' ').replace(/^./,letter=>letter.toUpperCase()),
  }));
}

async function importWebsitePhotos(){
  // Seed missing bundled JPEGs once so every application instance serves the same image bytes.
  return tx(async query=>{
    const existing=new Set((await websitePhotoLibrary(query)).map(photo=>photo.id));
    let added=0;
    for(const slug of websitePhotos){
      if(existing.has('website-'+slug))continue;
      const bytes=await fs.readFile(path.join(__dirname,'../public/img',slug+'.jpg'));
      const rows=await query(`INSERT INTO app_setting (setting_key,setting_value) VALUES ($1,$2)
        ON CONFLICT (setting_key) DO NOTHING RETURNING setting_key`, [websiteKey+slug,bytes.toString('base64')]);
      added+=rows.length;
    }
    return added;
  });
}

async function readWebsitePhoto(query,id){
  // Translate an editor library ID back into the stored JPEG payload.
  const slug=websiteSlug(id);
  if(!slug)return null;
  const [row]=await query('SELECT setting_value FROM app_setting WHERE setting_key=$1',[websiteKey+slug]);
  return row?{mime_type:'image/jpeg',data:Buffer.from(row.setting_value,'base64')}:null;
}

async function eligibleWebsitePhotoIds(query,ids){
  // Intersect requested bundled IDs with the imported allowlist before returning them to callers.
  const keys=ids.map(websiteSlug).filter(Boolean).map(slug=>websiteKey+slug);
  if(!keys.length)return [];
  const rows=await query('SELECT setting_key FROM app_setting WHERE setting_key=ANY($1::text[])',[keys]);
  return rows.map(row=>'website-'+row.setting_key.slice(websiteKey.length));
}

async function eligiblePhoto(query, id, lock = false) {
  // Verify one field photo still has approved content and complete, unwithdrawn consent.
  if(websiteSlug(id))return (await eligibleWebsitePhotoIds(query,[id])).length>0;
  if (!photoId(id)) return false;
  const [row] = await query(`SELECT ph.photo_id ${eligiblePhotos} AND ph.photo_id=$1
    ${lock ? 'FOR SHARE OF ph, fe, c' : ''}`, [id]);
  return !!row;
}

module.exports = { eligiblePhotos, eligiblePhoto, photoId, libraryPhotoId, websiteSlug, websiteSlugs,
  websitePhotoLibrary, eligibleWebsitePhotoIds, importWebsitePhotos, readWebsitePhoto };


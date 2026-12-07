const express = require('express')
const router = express.Router()
const { createClient } = require('@supabase/supabase-js')
const authenticate = require('../middleware/authMiddleware')
const { requireRole } = require('../middleware/roleGuard')
const { requireStudio } = require('../middleware/studioMiddleware')
const { sendEmail } = require('../services/eodEmail')

// All DB access goes through the Supabase JS client (HTTPS / REST API),
// not a direct pg connection — avoids IPv6 issues on Railway.
function adminClient() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
}

function tempPassword() {
  return `HW${Math.random().toString(36).slice(2, 8).toUpperCase()}${Math.floor(Math.random() * 90 + 10)}!`
}

async function getProfile(supabase, userId) {
  const { data } = await supabase.from('user_profiles').select('*').eq('id', userId).single()
  return data || {}
}

const ROLE_RANK = { tsa: 1, manager: 2, owner: 3 }

// Guard an admin action against a target user. Verifies the target is a member
// of the current studio and that the actor is allowed to act on them:
//  - the target must belong to req.studio (no cross-studio user management)
//  - a manager may only act on TSA accounts (never on owners or other managers)
//  - nobody may act on an account whose studio-role outranks their own
// Returns { ok } or { status, error } for the caller to relay.
async function authorizeTargetUser(supabase, req, targetId) {
  if (targetId === req.user.id) return { ok: true, targetRole: req.studio.role }

  const { data: membership, error } = await supabase
    .from('user_studios')
    .select('role')
    .eq('user_id', targetId)
    .eq('studio_id', req.studio.id)
    .maybeSingle()
  if (error) return { status: 500, error: error.message }
  if (!membership) return { status: 404, error: 'User is not a member of this studio' }

  const actorRank = ROLE_RANK[req.studio.role] || ROLE_RANK[req.role] || 0
  const targetRank = ROLE_RANK[membership.role] || 0
  if (req.studio.role === 'manager' && membership.role !== 'tsa') {
    return { status: 403, error: 'Managers can only manage TSA accounts' }
  }
  if (targetRank > actorRank) {
    return { status: 403, error: 'You cannot manage an account with a higher role' }
  }
  return { ok: true, targetRole: membership.role }
}

function formatUser(u, p, roleOverride) {
  return {
    id:                      u.id,
    email:                   u.email,
    name:                    p.full_name || u.user_metadata?.full_name || u.email?.split('@')[0] || 'Team Member',
    role:                    roleOverride || u.app_metadata?.role || 'tsa',
    phone:                   p.phone || null,
    birthday:                p.birthday || null,
    avatar_url:              p.avatar_url || u.user_metadata?.avatar_url || null,
    is_active:               p.is_active !== false,
    onboarding_completed_at: p.onboarding_completed_at || null,
    quiz_answers:            p.quiz_answers || {},
    created_at:              u.created_at,
  }
}

// ─── Own profile endpoints ────────────────────────────────────────────────────

// GET /api/users/me
router.get('/me', authenticate, async (req, res) => {
  try {
    const supabase = adminClient()
    const p = await getProfile(supabase, req.user.id)
    res.json(formatUser(req.user, p, req.role))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// PUT /api/users/me
router.put('/me', authenticate, async (req, res) => {
  const { full_name, phone, birthday, avatar_url } = req.body
  try {
    const supabase = adminClient()
    const existing = await getProfile(supabase, req.user.id)

    const { error: upsertErr } = await supabase.from('user_profiles').upsert({
      id:         req.user.id,
      full_name:  full_name  || existing.full_name  || null,
      phone:      phone      || existing.phone      || null,
      birthday:   birthday   || existing.birthday   || null,
      avatar_url: avatar_url || existing.avatar_url || null,
    }, { onConflict: 'id' })
    if (upsertErr) throw new Error(upsertErr.message)

    if (full_name) {
      await supabase.auth.admin.updateUserById(req.user.id, {
        user_metadata: { ...req.user.user_metadata, full_name },
      })
    }

    const p = await getProfile(supabase, req.user.id)
    res.json(formatUser(req.user, p, req.role))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// PUT /api/users/me/quiz — save quiz answers + optionally complete onboarding
router.put('/me/quiz', authenticate, async (req, res) => {
  const { quiz_answers = {}, complete_onboarding = true } = req.body
  const birthday = quiz_answers.birthday || null
  try {
    const supabase = adminClient()
    const existing = await getProfile(supabase, req.user.id)

    const { error } = await supabase.from('user_profiles').upsert({
      id:                      req.user.id,
      quiz_answers,
      birthday:                birthday || existing.birthday || null,
      onboarding_completed_at: complete_onboarding
        ? new Date().toISOString()
        : existing.onboarding_completed_at || null,
    }, { onConflict: 'id' })
    if (error) throw new Error(error.message)

    const p = await getProfile(supabase, req.user.id)
    res.json(p)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ─── Admin / user-management endpoints ───────────────────────────────────────

// GET /api/users — list all studio users merged with profiles
router.get('/', authenticate, requireStudio, async (req, res) => {
  try {
    const supabase = adminClient()

    // Get users assigned to this studio
    const { data: userStudios, error: usError } = await supabase
      .from('user_studios')
      .select('user_id, role')
      .eq('studio_id', req.studio.id)

    if (usError) return res.status(500).json({ error: usError.message })
    if (!userStudios || userStudios.length === 0) {
      return res.json([])
    }

    const userIds = userStudios.map(us => us.user_id)
    const roleMap = Object.fromEntries(userStudios.map(us => [us.user_id, us.role]))

    // Get auth user details for those users
    const { data: { users }, error } = await supabase.auth.admin.listUsers({ perPage: 200 })
    if (error) return res.status(500).json({ error: error.message })

    const studioUsers = users.filter(u => userIds.includes(u.id))

    // Get profiles
    const { data: profiles } = await supabase
      .from('user_profiles')
      .select('*')
      .in('id', userIds)

    const pm = Object.fromEntries((profiles || []).map(p => [p.id, p]))

    res.json(studioUsers.map(u => formatUser(u, pm[u.id] || {}, roleMap[u.id])))
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// POST /api/users — create new team member
router.post('/', authenticate, requireStudio, requireRole('owner', 'manager'), async (req, res) => {
  const { email, full_name, role = 'tsa', phone, birthday } = req.body
  if (!email?.trim() || !full_name?.trim()) {
    return res.status(400).json({ error: 'email and full_name are required' })
  }
  if (req.role === 'manager' && role !== 'tsa') {
    return res.status(403).json({ error: 'Managers can only create TSA accounts' })
  }
  if (!['owner', 'manager', 'tsa'].includes(role)) {
    return res.status(400).json({ error: 'Invalid role' })
  }

  try {
    const supabase = adminClient()
    const emailNorm = email.trim().toLowerCase()

    // Does an account with this email already exist? (e.g. someone who already
    // works at another studio.) If so, link that account to THIS studio instead
    // of failing with "email already taken".
    const { data: { users: allUsers }, error: listErr } = await supabase.auth.admin.listUsers({ perPage: 200 })
    if (listErr) return res.status(500).json({ error: listErr.message })
    const existing = (allUsers || []).find(u => u.email?.toLowerCase() === emailNorm)

    if (existing) {
      // Already a member of this studio? Nothing to do.
      const { data: membership } = await supabase
        .from('user_studios')
        .select('role')
        .eq('user_id', existing.id)
        .eq('studio_id', req.studio.id)
        .maybeSingle()
      if (membership) {
        return res.status(409).json({ error: 'This person is already on this studio’s team.' })
      }

      // Link the existing account to this studio with the requested role.
      const { error: linkErr } = await supabase.from('user_studios').insert({
        user_id:   existing.id,
        studio_id: req.studio.id,
        role,
      })
      if (linkErr) return res.status(400).json({ error: linkErr.message })

      // Ensure a profile row exists — without clobbering their existing details.
      const prof = await getProfile(supabase, existing.id)
      await supabase.from('user_profiles').upsert({
        id:        existing.id,
        full_name: prof.full_name || full_name,
        phone:     prof.phone     || phone    || null,
        birthday:  prof.birthday  || birthday || null,
      }, { onConflict: 'id' })

      const p = await getProfile(supabase, existing.id)
      return res.json({ ...formatUser(existing, p, role), linked_existing: true })
    }

    // Brand-new person — create the account.
    const pwd = tempPassword()
    const { data: { user }, error: createErr } = await supabase.auth.admin.createUser({
      email,
      password:      pwd,
      email_confirm: true,
      user_metadata: { full_name },
      app_metadata:  { role },
    })
    if (createErr) return res.status(400).json({ error: createErr.message })

    await supabase.from('user_profiles').upsert(
      { id: user.id, full_name, phone: phone || null, birthday: birthday || null },
      { onConflict: 'id', ignoreDuplicates: true }
    )

    // Assign user to current studio
    await supabase.from('user_studios').insert({
      user_id: user.id,
      studio_id: req.studio.id,
      role,
    })

    res.json({
      id: user.id, email: user.email, name: full_name, role,
      phone: phone || null, birthday: birthday || null,
      is_active: true, temp_password: pwd, onboarding_completed_at: null,
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// PUT /api/users/:id — update any user (owner/manager only)
router.put('/:id', authenticate, requireStudio, requireRole('owner', 'manager'), async (req, res) => {
  const { id } = req.params
  const { full_name, role, phone, birthday, email } = req.body

  if (req.role === 'manager' && role && role !== 'tsa') {
    return res.status(403).json({ error: 'Managers can only assign TSA role' })
  }

  try {
    const supabase = adminClient()
    const auth = await authorizeTargetUser(supabase, req, id)
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error })

    const authUpdates = {}
    if (full_name) authUpdates.user_metadata = { full_name }
    if (role)      authUpdates.app_metadata  = { role }
    if (email)     authUpdates.email         = email
    if (Object.keys(authUpdates).length) {
      const { error } = await supabase.auth.admin.updateUserById(id, authUpdates)
      if (error) return res.status(400).json({ error: error.message })
    }

    const existing = await getProfile(supabase, id)
    await supabase.from('user_profiles').upsert({
      id,
      full_name: full_name || existing.full_name || null,
      phone:     phone     || existing.phone     || null,
      birthday:  birthday  || existing.birthday  || null,
    }, { onConflict: 'id' })

    // Update user_studios role if role changed
    if (role) {
      await supabase
        .from('user_studios')
        .update({ role })
        .eq('user_id', id)
        .eq('studio_id', req.studio.id)
    }

    // Fetch the updated user to get current email
    const { data: { user: updatedUser } } = await supabase.auth.admin.getUserById(id)
    const p = await getProfile(supabase, id)
    res.json({
      id,
      email:    updatedUser?.email || null,
      name:     p.full_name,
      role:     role || updatedUser?.app_metadata?.role || 'tsa',
      phone:    p.phone,
      birthday: p.birthday,
      is_active: p.is_active,
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// PATCH /api/users/:id/deactivate
router.patch('/:id/deactivate', authenticate, requireStudio, requireRole('owner', 'manager'), async (req, res) => {
  const { id } = req.params
  if (id === req.user.id) return res.status(400).json({ error: 'Cannot deactivate your own account' })
  try {
    const supabase = adminClient()
    const auth = await authorizeTargetUser(supabase, req, id)
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error })

    const { error } = await supabase.auth.admin.updateUserById(id, { ban_duration: '876000h' })
    if (error) return res.status(400).json({ error: error.message })
    // Upsert: many users have no profile row yet, so UPDATE alone would be a no-op
    const { error: profileError } = await supabase
      .from('user_profiles')
      .upsert({ id, is_active: false }, { onConflict: 'id' })
    if (profileError) return res.status(400).json({ error: profileError.message })

    // Reassign this user's B2B contacts to the owner so nothing is orphaned.
    try {
      const { data: { users } } = await supabase.auth.admin.listUsers({ perPage: 200 })
      const owner = (users || []).find(u => u.email?.toLowerCase() === (process.env.OWNER_EMAIL || '').toLowerCase())
      if (owner && owner.id !== id) {
        await supabase.from('b2b_contacts')
          .update({ assigned_to: owner.id, updated_at: new Date().toISOString() })
          .eq('assigned_to', id)
      }
    } catch (e) { console.error('[deactivate] B2B reassign failed:', e.message) }

    res.json({ success: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// PATCH /api/users/:id/reactivate
router.patch('/:id/reactivate', authenticate, requireStudio, requireRole('owner', 'manager'), async (req, res) => {
  const { id } = req.params
  try {
    const supabase = adminClient()
    const auth = await authorizeTargetUser(supabase, req, id)
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error })

    const { error } = await supabase.auth.admin.updateUserById(id, { ban_duration: 'none' })
    if (error) return res.status(400).json({ error: error.message })
    const { error: profileError } = await supabase
      .from('user_profiles')
      .upsert({ id, is_active: true }, { onConflict: 'id' })
    if (profileError) return res.status(400).json({ error: profileError.message })
    res.json({ success: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// POST /api/users/:id/reset-password
// Supabase generateLink (type: 'recovery') both generates the link AND sends
// the reset email via Supabase's own email system — no nodemailer needed here.
router.post('/:id/reset-password', authenticate, requireStudio, requireRole('owner', 'manager'), async (req, res) => {
  const { id } = req.params
  try {
    const sb = adminClient()
    const auth = await authorizeTargetUser(sb, req, id)
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error })

    const { data: { user }, error: userErr } = await sb.auth.admin.getUserById(id)
    if (userErr || !user) return res.status(404).json({ error: 'User not found' })

    const redirectTo = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/reset-password`
    const { data: linkData, error } = await sb.auth.admin.generateLink({
      type: 'recovery',
      email: user.email,
      options: { redirectTo },
    })
    if (error) return res.status(400).json({ error: error.message })

    res.json({ sent: true, email: user.email, reset_link: linkData?.properties?.action_link || null })
  } catch (err) {
    console.error('[reset-password]', err.message)
    res.status(500).json({ error: err.message })
  }
})

// POST /api/users/:id/set-password
// Owner/manager sets a password directly — no email needed.
// They share the temp password with the TSA in person or via text.
router.post('/:id/set-password', authenticate, requireStudio, requireRole('owner', 'manager'), async (req, res) => {
  const { id } = req.params
  const { password } = req.body
  if (!password || password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' })
  }
  try {
    const supabase = adminClient()
    const auth = await authorizeTargetUser(supabase, req, id)
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error })

    const { error } = await supabase.auth.admin.updateUserById(id, { password })
    if (error) return res.status(400).json({ error: error.message })
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ─── Location (studio) management ────────────────────────────────────────────
// Owner-only: control which studios a team member can access, and their role at
// each. An owner can only grant/revoke access to studios they themselves own, so
// nobody can hand out access to a studio they don't control.

// Studio IDs where the actor is an owner (the locations they may manage).
async function actorOwnerStudioIds(supabase, userId) {
  const { data, error } = await supabase
    .from('user_studios').select('studio_id').eq('user_id', userId).eq('role', 'owner')
  if (error) throw new Error(error.message)
  return (data || []).map(r => r.studio_id)
}

// GET /api/users/:id/locations — the owner's studios + this member's access at each
router.get('/:id/locations', authenticate, requireStudio, requireRole('owner'), async (req, res) => {
  try {
    const supabase = adminClient()
    const ownerIds = await actorOwnerStudioIds(supabase, req.user.id)
    if (!ownerIds.length) return res.json({ studios: [] })

    const [{ data: studios, error: sErr }, { data: targetRows, error: tErr }] = await Promise.all([
      supabase.from('studios').select('id, code, name').in('id', ownerIds),
      supabase.from('user_studios').select('studio_id, role').eq('user_id', req.params.id),
    ])
    if (sErr) return res.status(500).json({ error: sErr.message })
    if (tErr) return res.status(500).json({ error: tErr.message })

    const roleByStudio = Object.fromEntries((targetRows || []).map(r => [r.studio_id, r.role]))
    const list = (studios || [])
      .map(s => ({
        id: s.id, code: s.code, name: s.name,
        is_member: Object.prototype.hasOwnProperty.call(roleByStudio, s.id),
        role: roleByStudio[s.id] || null,
      }))
      .sort((a, b) => a.code.localeCompare(b.code))
    res.json({ studios: list })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// POST /api/users/:id/locations — grant access to a studio (or change role there)
router.post('/:id/locations', authenticate, requireStudio, requireRole('owner'), async (req, res) => {
  const { id } = req.params
  const { studio_id, role = 'tsa' } = req.body
  if (!studio_id) return res.status(400).json({ error: 'studio_id is required' })
  if (!['owner', 'manager', 'tsa'].includes(role)) return res.status(400).json({ error: 'Invalid role' })
  try {
    const supabase = adminClient()
    const ownerIds = await actorOwnerStudioIds(supabase, req.user.id)
    if (!ownerIds.includes(studio_id)) {
      return res.status(403).json({ error: 'You can only manage locations you own' })
    }
    const { error } = await supabase.from('user_studios')
      .upsert({ user_id: id, studio_id, role }, { onConflict: 'user_id,studio_id' })
    if (error) return res.status(400).json({ error: error.message })
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// DELETE /api/users/:id/locations/:studioId — revoke access to a studio
router.delete('/:id/locations/:studioId', authenticate, requireStudio, requireRole('owner'), async (req, res) => {
  const { id, studioId } = req.params
  try {
    const supabase = adminClient()
    const ownerIds = await actorOwnerStudioIds(supabase, req.user.id)
    if (!ownerIds.includes(studioId)) {
      return res.status(403).json({ error: 'You can only manage locations you own' })
    }
    if (id === req.user.id) {
      return res.status(400).json({ error: 'You cannot remove your own access to a location.' })
    }
    // Never orphan a member — they must keep at least one location.
    const { data: all, error: allErr } = await supabase
      .from('user_studios').select('studio_id').eq('user_id', id)
    if (allErr) return res.status(500).json({ error: allErr.message })
    if ((all || []).length <= 1) {
      return res.status(400).json({ error: 'This is the member’s only location. Deactivate the account instead of removing their last location.' })
    }
    const { error } = await supabase.from('user_studios')
      .delete().eq('user_id', id).eq('studio_id', studioId)
    if (error) return res.status(400).json({ error: error.message })
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// POST /api/users/me/change-password
// Authenticated user changes their own password.
router.post('/me/change-password', authenticate, async (req, res) => {
  const { password } = req.body
  if (!password || password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' })
  }
  try {
    const { error } = await adminClient().auth.admin.updateUserById(req.user.id, { password })
    if (error) return res.status(400).json({ error: error.message })
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

module.exports = router

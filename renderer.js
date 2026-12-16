const submitButton = document.getElementById("submit")
const stopButton = document.getElementById("stop")
const loginButton = document.getElementById("open-login")
const questions = document.getElementById("info-qcount")
const smartscore = document.getElementById("info-smartscore")

const loadingScreen = document.getElementById("loading")
const loadingStatus = document.getElementById("loading-status")

const loginScreen = document.getElementById("login-screen")
const loginForm = document.getElementById("login-form")

const AIkeyScreen = document.getElementById("aikey-screen")
const AIkeyForm = document.getElementById("aikey-form")

const questionStatus = document.getElementById("question-status")
const activityLog = document.getElementById("activity-log")
function logLine(text) {
    if (!activityLog || text === undefined || text === null || text === "") return
    const div = document.createElement("div")
    div.textContent = "[" + new Date().toLocaleTimeString() + "] " + text
    activityLog.appendChild(div)
    while (activityLog.children.length > 300) activityLog.removeChild(activityLog.firstChild)
    activityLog.scrollTop = activityLog.scrollHeight
}

const image = document.getElementById("image")

setLoading(true, "Checking the saved i-Ready session")

submitButton.addEventListener("click", () => {
    window.ixlSolver.sendStart()
})

stopButton.addEventListener("click", () => {
    window.ixlSolver.sendStop()
})

loginButton.addEventListener("click", () => {
    // Opens the Clever SSO portal in the persistent Chrome.
    window.ixlSolver.openLogin()
})
const loginChromeButton = document.getElementById("open-chrome-login")
if (loginChromeButton) loginChromeButton.addEventListener("click", () => {
    // Just puts the chosen account's Chrome on Clever for manual sign-in.
    window.ixlSolver.openChromeLogin()
})

// Paste-a-URL mode: drive any site, not just i-Ready.
const siteUrlInput = document.getElementById("site-url")
const solveUrlButton = document.getElementById("solve-url")
if (siteUrlInput) {
    siteUrlInput.value = localStorage.getItem("lastSiteUrl") || ""
    siteUrlInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && solveUrlButton) solveUrlButton.click()
    })
}
if (siteUrlInput && solveUrlButton) {
    solveUrlButton.addEventListener("click", () => {
        const url = siteUrlInput.value.trim()
        if (!url) {
            questionStatus.textContent = "Paste a site URL first"
            return
        }
        localStorage.setItem("lastSiteUrl", url)
        window.ixlSolver.solveUrl(url)
    })
}

// Account dropdown next to Open Clever login: 0 = Account 1 (default, unchanged),
// 1 = Account 2 (own Chrome folder/port from Settings), 2 = clean Chrome.
// Each slot is a separate Chrome instance, so switching never touches another
// account's sign-in.
const accountSelect = document.getElementById("account-select")
if (accountSelect) {
    const savedIdx = localStorage.getItem("aiAccountIdx") || "0"
    accountSelect.value = savedIdx
    if (window.ixlSolver.listAccounts) {
        window.ixlSolver.listAccounts().then((list) => {
            if (!Array.isArray(list)) return
            for (const a of list) {
                const opt = accountSelect.options[a.idx]
                if (opt && a.label) opt.textContent = a.label
            }
        }).catch(() => {})
    }
    accountSelect.addEventListener("change", () => {
        localStorage.setItem("aiAccountIdx", accountSelect.value)
        window.ixlSolver.setAccountIdx(Number(accountSelect.value))
    })
    // Re-apply a previously chosen non-default account.
    if (savedIdx !== "0") window.ixlSolver.setAccountIdx(Number(savedIdx))
}

window.ixlSolver.onInfo((value) => {
    questions.textContent = value.qcount
    smartscore.textContent = value.smartscore
    if (value.image) image.src = `data:image/png;base64,${value.image}`
})

window.ixlSolver.onResult((value) => {
    console.log(value)
    logLine(value ? "CORRECT" : "WRONG")
})

window.ixlSolver.onStatus((value) => {
    if (value !== "ready") logLine(value)
    if (value !== "ready") {
        setLoading(true, value)
    } else {
        setLoading(false, value)
    }
})

window.ixlSolver.onLoginRequest((value) => {
    loginScreen.style.display = "flex"
    loginForm.username.value = ""
    loginForm.password.value = ""
})

window.ixlSolver.onLoginResult((value) => {
    loginScreen.style.display = "none"
})

window.ixlSolver.onAIRequest((value) => {
    const savedKey = (localStorage.getItem("aiKey") || "").trim()
    const savedType = localStorage.getItem("aiType") || "local"
    if (savedKey && looksValidKey(savedType, savedKey)) {
        // A usable key was saved on a previous run: apply it silently so the
        // user never re-enters credentials. The main process starts the loop.
        window.ixlSolver.sendAIKey([savedType, savedKey, localStorage.getItem("aiBase") || "", localStorage.getItem("aiModel") || ""])
        AIkeyScreen.style.display = "none"
        return
    }
    // No saved key, or one that cannot be valid for the chosen provider:
    // show the prompt instead of firing a doomed request.
    showKeyScreen(savedKey ? "The saved key looks invalid for " + savedType + ". Paste a valid one." : "")
})

window.ixlSolver.onAIError((value) => {
    // The provider rejected the key at call time: let the user replace it.
    showKeyScreen(value || "The API key was rejected. Paste a valid one.")
})

function looksValidKey(type, key) {
    if (!key) return false
    if (type === "gemini") return /^AIza[0-9A-Za-z_-]{30,}$/.test(key)
    if (type === "claude") return /^sk-ant-[0-9A-Za-z_-]{20,}$/.test(key)
    if (type === "local") return key.length > 8
    return key.length > 20
}

function showKeyScreen(hint) {
    AIkeyScreen.style.display = "flex"
    AIkeyForm.aiKey.value = ""
    AIkeyForm.aiType.value = localStorage.getItem("aiType") || "local"
    const el = document.getElementById("ai-hint")
    if (el) el.textContent = hint || ""
}

window.ixlSolver.onAIResult((value) => {
    AIkeyScreen.style.display = "none"
})

window.ixlSolver.onQuestionStatus((value) => {
    questionStatus.textContent = value
    logLine(value)
})

window.ixlSolver.onUrlRequest(() => {})

AIkeyForm.addEventListener("submit", (event) => {
    event.preventDefault()

    const key = document.getElementById("aiKey").value.trim()
    const aiType = document.getElementById("aiType").value
    const hint = document.getElementById("ai-hint")
    if (hint) hint.textContent = ""
    if (!key) return
    window.ixlSolver.sendAIKey([aiType, key, localStorage.getItem("aiBase") || "", localStorage.getItem("aiModel") || ""])
    AIkeyScreen.style.display = "none"

    localStorage.setItem("aiKey", key)
    localStorage.setItem("aiType", aiType)
})

// NOTE: index.html has no #login-form element (login happens in Chrome).
// Guarding this is essential: an unguarded throw here killed every handler
// below it (Settings button, toggles) on each launch.
if (loginForm) loginForm.addEventListener("submit", (event) => {
    event.preventDefault()
    loginScreen.style.display = "none"
})

const loginCloseButton = document.getElementById("login-close")
if (loginCloseButton) loginCloseButton.addEventListener("click", () => {
    loginScreen.style.display = "none"
})

function setLoading(isLoading, status) {
    loadingScreen.style.display = isLoading ? "flex" : "none"
    loadingStatus.textContent = status
}

function vineboom(wrong = false) {
    const boom = document.getElementById("wrong-boom")
    boom.style.display = wrong ? "flex" : "none"
    boom.style.animation = "vineboom 0.25s forwards"

    setTimeout(() => {
        boom.style.display = "none"
        boom.style.animation = ""
    }, 2500)
}

// Settings panel wiring
const settingsButton = document.getElementById("settings")
const settingsPanel = document.getElementById("settings-panel")
const settingsClose = document.getElementById("settings-close")
if (settingsButton && settingsPanel) {
  settingsButton.addEventListener("click", () => {
    settingsPanel.style.display = "flex"
  })
}
if (settingsClose && settingsPanel) {
  settingsClose.addEventListener("click", () => {
    settingsPanel.style.display = "none"
  })
}
// Main-process OPTIONS keys are camelCase; map element ids to them (sending
// the raw id previously made every toggle a no-op in the main process).
const OPT_KEYS = {
  "opt-auto-enter": "autoEnter",
  "opt-dismiss-idle": "dismissIdle",
  "opt-retry-wrong": "retryWrong",
  "opt-auto-advance": "autoAdvance",
}
const OPT_IDS = Object.fromEntries(Object.entries(OPT_KEYS).map(([id, key]) => [key, id]))
Object.entries(OPT_KEYS).forEach(([id, key]) => {
  const cb = document.getElementById(id)
  if (!cb) return
  const saved = localStorage.getItem("opt_" + key)
  if (saved !== null) cb.checked = saved === "1"
  window.ixlSolver.setOption(key, cb.checked)
  cb.addEventListener("change", () => {
    localStorage.setItem("opt_" + key, cb.checked ? "1" : "0")
    window.ixlSolver.setOption(key, cb.checked)
  })
})
window.ixlSolver.onOptionChange((name, value) => {
  const cb = document.getElementById(OPT_IDS[name] || name)
  if (cb) cb.checked = value
})

// Local model endpoint settings (persisted, applied to main immediately)
const localBaseInput = document.getElementById("opt-local-base")
const localModelInput = document.getElementById("opt-local-model")
if (localBaseInput) localBaseInput.value = localStorage.getItem("aiBase") || "http://127.0.0.1:8010/v1"
if (localModelInput) {
  // Migrate the previous default to the model the local gateway serves now.
  if (localStorage.getItem("aiModel") === "qwen3.5-4b") localStorage.setItem("aiModel", "sparkx2.5-4b")
  localModelInput.value = localStorage.getItem("aiModel") || "sparkx2.5-4b"
}
const customInstructionsInput = document.getElementById("opt-custom-instructions")
if (customInstructionsInput) {
  customInstructionsInput.value = localStorage.getItem("customInstructions") || ""
  window.ixlSolver.setCustomInstructions(customInstructionsInput.value)
  customInstructionsInput.addEventListener("input", () => {
    localStorage.setItem("customInstructions", customInstructionsInput.value)
    window.ixlSolver.setCustomInstructions(customInstructionsInput.value)
  })
}
function saveLocalConfig() {
  const base = localBaseInput ? localBaseInput.value.trim() : ""
  const modelName = localModelInput ? localModelInput.value.trim() : ""
  localStorage.setItem("aiBase", base)
  localStorage.setItem("aiModel", modelName)
  window.ixlSolver.setLocalConfig(base, modelName)
}
;[localBaseInput, localModelInput].forEach((el) => {
  if (el) el.addEventListener("change", saveLocalConfig)
})
window.ixlSolver.setLocalConfig(localStorage.getItem("aiBase") || "", localStorage.getItem("aiModel") || "")

// Account labels (kept for the Settings panel; the header uses the email field)
const acct1Input = document.getElementById("opt-account-1")
const acct2Input = document.getElementById("opt-account-2")
if (acct1Input) acct1Input.value = localStorage.getItem("acct1Label") || ""
if (acct2Input) acct2Input.value = localStorage.getItem("acct2Label") || ""
function saveAccountLabels() {
  if (acct1Input) localStorage.setItem("acct1Label", acct1Input.value.trim())
  if (acct2Input) localStorage.setItem("acct2Label", acct2Input.value.trim())
}
;[acct1Input, acct2Input].forEach((el) => {
  if (el) el.addEventListener("change", saveAccountLabels)
})

// Fallback Chrome profile used when no email is typed
const profile1NameInput = document.getElementById("opt-profile1-name")
const profile2DirInput = document.getElementById("opt-profile2-dir")
const profile2NameInput = document.getElementById("opt-profile2-name")
if (profile1NameInput) profile1NameInput.value = localStorage.getItem("profile1Name") || "Profile 1"
if (profile2DirInput) profile2DirInput.value = localStorage.getItem("profile2Dir") || ""
if (profile2NameInput) profile2NameInput.value = localStorage.getItem("profile2DirName") || ""
function saveProfileConfig() {
  const name1 = profile1NameInput ? profile1NameInput.value.trim() : ""
  const dir = profile2DirInput ? profile2DirInput.value.trim() : ""
  const name = profile2NameInput ? profile2NameInput.value.trim() : ""
  localStorage.setItem("profile1Name", name1 || "Profile 1")
  localStorage.setItem("profile2Dir", dir)
  localStorage.setItem("profile2DirName", name)
  window.ixlSolver.setProfile(0, dir, name, name1 || "Profile 1")
}
;[profile1NameInput, profile2DirInput, profile2NameInput].forEach((el) => {
  if (el) el.addEventListener("change", saveProfileConfig)
})

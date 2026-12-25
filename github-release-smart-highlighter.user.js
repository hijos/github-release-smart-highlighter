// ==UserScript==
// @name:zh-CN        GitHub Release 智能高亮与自动定位
// @name              GitHub Release Smart Highlighter
// @namespace         https://github.com/hijos/github-release-smart-highlighter
// @version           0.2.0
// @description       Automatically jump to and highlight the best GitHub Release installer matching your OS & architecture.
// @description:zh-CN 自动展开并定位最新版本的推荐安装包，滚动到旧版本时展开并高亮其 Assets，支持桌面端与移动端独立配置。
// @author            hijos
// @license           MIT
// @homepageURL       https://github.com/hijos/github-release-smart-highlighter
// @supportURL        https://github.com/hijos/github-release-smart-highlighter/issues
// @match             https://github.com/*
// @grant             GM_getValue
// @grant             GM_setValue
// @grant             GM_registerMenuCommand
// @run-at            document-end
// ==/UserScript==

(function () {
    'use strict';

    // 仅在仓库 Releases 浏览路径白名单生效（自动排除 new / edit / expanded_assets / download 等路径）
    function isReleasePage() {
        const pathname = location.pathname;
        return (
            /^\/[^/]+\/[^/]+\/releases\/?$/.test(pathname) ||
            /^\/[^/]+\/[^/]+\/releases\/latest\/?$/.test(pathname) ||
            /^\/[^/]+\/[^/]+\/releases\/tag\/.+$/.test(pathname)
        );
    }

    function getPageKey() {
        return location.pathname + location.search;
    }

    function getRepoContext() {
        const m = location.pathname.match(/^\/([^/]+)\/([^/]+)\/releases(?:\/tag\/(.+))?/);
        if (!m) return { owner: '', repo: '', tagRaw: '', tagDecoded: '' };
        const tagRaw = m[3] ? m[3].replace(/\/+$/, '') : '';
        let tagDecoded = tagRaw;
        if (tagRaw) {
            try {
                tagDecoded = decodeURIComponent(tagRaw);
            } catch (e) {}
        }
        return {
            owner: m[1],
            repo: m[2],
            tagRaw,
            tagDecoded
        };
    }

    function prefersReducedMotion() {
        try {
            return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
        } catch (e) {
            return false;
        }
    }

    // 页面运行时状态
    let routeGeneration = 0;
    let lastKnownPageKey = getPageKey();
    let didAutoScrollPageKey = null;
    let forceScrollNextScanPageKey = null;
    let userInteractedPageKey = null;
    let pendingScrollRafId = null;
    let currentBestRow = null;
    let currentBestHref = '';
    let currentDesktopBest = null;
    let currentMobileBest = null;
    let currentActiveTarget = 'desktop';
    let userSwitchedTargetPageKey = null;
    let currentPrimaryContainer = null;
    let currentScanContext = null;

    const containerCacheMap = new WeakMap();
    const containerLoadState = new WeakMap();
    const userCollapsedDetails = new WeakSet();
    const visibleAssetContainers = new WeakSet();
    const watchedAssetContainers = new Set();
    const boundNavBars = new WeakSet();
    const activeAbortControllers = new Set();
    const inFlightUrlPromises = new Map();

    // ═══════════════════════════════════════════════════════════
    // §0  持久化用户设置（区分桌面端与移动端，扩展菜单触发）
    // ═══════════════════════════════════════════════════════════

    const SETTINGS_STORAGE_KEY = 'gh_rsh_settings_v1';

    const DEFAULT_SETTINGS = Object.freeze({
        desktopOs: 'auto',
        desktopArch: 'auto',
        desktopFormat: 'auto',
        mobileOs: 'auto',
        mobileArch: 'auto',
        releasePreference: 'all',
        autoScroll: true,
        showNavBar: true
    });

    const VALID_DESKTOP_OS_VALUES = new Set(['auto', 'windows', 'darwin', 'linux', 'off']);
    const VALID_MOBILE_OS_VALUES = new Set(['auto', 'android', 'ios', 'off']);
    const VALID_DESKTOP_ARCH_VALUES = new Set(['auto', 'amd64', 'arm64', 'x86', 'arm', 'loong64', 'riscv64']);
    const VALID_MOBILE_ARCH_VALUES = new Set(['auto', 'arm64', 'arm', 'amd64', 'x86']);
    const VALID_FORMAT_VALUES = new Set([
        'auto', 'installer', 'portable', 'deb', 'rpm', 'appimage', 'pkg_tar', 'flatpak', 'bare'
    ]);
    const VALID_RELEASE_PREF_VALUES = new Set(['all', 'stable']);

    function isDesktopOs(os) {
        return os === 'windows' || os === 'darwin' || os === 'linux';
    }

    function isMobileOs(os) {
        return os === 'android' || os === 'ios';
    }

    function sanitizeSettings(raw) {
        const src = raw && typeof raw === 'object' ? raw : {};

        // 兼容旧版 v1.5 单平台配置自动迁移
        const hasNewFields =
            Object.prototype.hasOwnProperty.call(src, 'desktopOs') ||
            Object.prototype.hasOwnProperty.call(src, 'mobileOs');

        if (!hasNewFields && Object.prototype.hasOwnProperty.call(src, 'osOverride')) {
            const legacyOs = src.osOverride;
            const legacyArch = src.archOverride;
            const legacyFormat = VALID_FORMAT_VALUES.has(src.preferredFormat)
                ? src.preferredFormat
                : DEFAULT_SETTINGS.desktopFormat;

            let desktopOs = DEFAULT_SETTINGS.desktopOs;
            let desktopArch = DEFAULT_SETTINGS.desktopArch;
            let mobileOs = DEFAULT_SETTINGS.mobileOs;
            let mobileArch = DEFAULT_SETTINGS.mobileArch;

            if (isDesktopOs(legacyOs)) {
                desktopOs = legacyOs;
                desktopArch = VALID_DESKTOP_ARCH_VALUES.has(legacyArch) ? legacyArch : 'auto';
                mobileOs = 'off';
            } else if (isMobileOs(legacyOs)) {
                desktopOs = 'off';
                mobileOs = legacyOs;
                mobileArch = VALID_MOBILE_ARCH_VALUES.has(legacyArch) ? legacyArch : 'auto';
            } else {
                desktopArch = VALID_DESKTOP_ARCH_VALUES.has(legacyArch) ? legacyArch : 'auto';
                mobileArch = VALID_MOBILE_ARCH_VALUES.has(legacyArch) ? legacyArch : 'auto';
            }

            return {
                desktopOs,
                desktopArch,
                desktopFormat: legacyFormat,
                mobileOs,
                mobileArch,
                releasePreference: DEFAULT_SETTINGS.releasePreference,
                autoScroll: typeof src.autoScroll === 'boolean' ? src.autoScroll : DEFAULT_SETTINGS.autoScroll,
                showNavBar: typeof src.showNavBar === 'boolean' ? src.showNavBar : DEFAULT_SETTINGS.showNavBar
            };
        }

        return {
            desktopOs: VALID_DESKTOP_OS_VALUES.has(src.desktopOs) ? src.desktopOs : DEFAULT_SETTINGS.desktopOs,
            desktopArch: VALID_DESKTOP_ARCH_VALUES.has(src.desktopArch)
                ? src.desktopArch
                : DEFAULT_SETTINGS.desktopArch,
            desktopFormat: VALID_FORMAT_VALUES.has(src.desktopFormat)
                ? src.desktopFormat
                : DEFAULT_SETTINGS.desktopFormat,
            mobileOs: VALID_MOBILE_OS_VALUES.has(src.mobileOs) ? src.mobileOs : DEFAULT_SETTINGS.mobileOs,
            mobileArch: VALID_MOBILE_ARCH_VALUES.has(src.mobileArch) ? src.mobileArch : DEFAULT_SETTINGS.mobileArch,
            releasePreference: VALID_RELEASE_PREF_VALUES.has(src.releasePreference)
                ? src.releasePreference
                : DEFAULT_SETTINGS.releasePreference,
            autoScroll: typeof src.autoScroll === 'boolean' ? src.autoScroll : DEFAULT_SETTINGS.autoScroll,
            showNavBar: typeof src.showNavBar === 'boolean' ? src.showNavBar : DEFAULT_SETTINGS.showNavBar
        };
    }

    function loadSettings() {
        try {
            if (typeof GM_getValue === 'function') {
                const stored = GM_getValue(SETTINGS_STORAGE_KEY, null);
                if (typeof stored === 'string') {
                    return sanitizeSettings(JSON.parse(stored));
                }
                return sanitizeSettings(stored);
            }
            const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
            if (raw) return sanitizeSettings(JSON.parse(raw));
        } catch (e) {}
        return { ...DEFAULT_SETTINGS };
    }

    function saveSettings(nextSettings) {
        const clean = sanitizeSettings(nextSettings);
        userSettings = clean;
        try {
            if (typeof GM_setValue === 'function') {
                GM_setValue(SETTINGS_STORAGE_KEY, clean);
            } else {
                localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(clean));
            }
        } catch (e) {}
        return clean;
    }

    let userSettings = loadSettings();

    // ═══════════════════════════════════════════════════════════
    // §1  平台与架构探测（按需惰性初始化 + unknown 降级 + Client Hints）
    // ═══════════════════════════════════════════════════════════

    let cachedProfile = null;
    let profileInitPromise = null;
    let profileRefined = false;
    let profileWaitTimedOut = false;

    function detectMacArchByWebGL() {
        let gl = null;
        try {
            const canvas = document.createElement('canvas');
            gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
            if (gl) {
                const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
                if (debugInfo) {
                    const renderer = String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || '').toLowerCase();
                    if (/\b(?:intel|amd|radeon|nvidia|geforce)\b/.test(renderer)) {
                        return 'amd64';
                    }
                    if (!/\b(?:llvmpipe|swiftshader)\b/.test(renderer) && /\bapple\s+m\d+\b/.test(renderer)) {
                        return 'arm64';
                    }
                    // 非 Safari 出现 "Apple GPU" 多为 Apple Silicon；Safari 在 Intel/Apple Silicon 上均可能返回 "Apple GPU"
                    const ua = navigator.userAgent || '';
                    const isSafari = /Safari\//i.test(ua) && !/Chrome|Chromium|Edg|OPR|Firefox/i.test(ua);
                    if (!isSafari && /\bapple\s+gpu\b/.test(renderer)) {
                        return 'arm64';
                    }
                }
            }
        } catch (e) {} finally {
            try {
                gl?.getExtension('WEBGL_lose_context')?.loseContext();
            } catch (e) {}
        }
        // 无法可靠确认时返回 unknown，避免在抗指纹浏览器或 Safari 上误推 Intel/ARM
        return 'unknown';
    }

    function detectPlatformSync() {
        const ua = navigator.userAgent || '';
        const plat = navigator.platform || '';
        const uaPlat = (navigator.userAgentData && navigator.userAgentData.platform) || '';
        const maxTouchPoints = Number(navigator.maxTouchPoints || 0);

        let os = '';
        if (/Windows/i.test(uaPlat) || /Windows/i.test(ua) || /^Win/i.test(plat)) {
            os = 'windows';
        } else if (/Android/i.test(uaPlat) || /Android/i.test(ua)) {
            os = 'android';
        } else if (/iOS|iPhone|iPad|iPod/i.test(uaPlat) || /iPhone|iPad|iPod/i.test(ua)) {
            os = 'ios';
        } else if (/macOS|Mac/i.test(uaPlat) || /Mac OS X|Macintosh|MacIntel/i.test(ua) || /Mac/i.test(plat)) {
            // iPadOS 桌面模式常表现为 MacIntel + 多点触控
            os = maxTouchPoints > 1 && /MacIntel/i.test(plat) ? 'ios' : 'darwin';
        } else if (/Linux|CrOS/i.test(uaPlat) || /Linux|X11|CrOS/i.test(ua) || /Linux/i.test(plat)) {
            os = 'linux';
        }

        let winVersion = null;
        if (os === 'windows') {
            const ntMatch = ua.match(/Windows NT (\d+\.\d+)/);
            if (ntMatch) {
                const ntVer = parseFloat(ntMatch[1]);
                if (ntVer <= 6.1) winVersion = '7';
                else if (ntVer <= 6.3) winVersion = '8';
                else winVersion = '10+';
            }
        }

        let arch = 'unknown';
        if (os === 'darwin') {
            arch = detectMacArchByWebGL();
        } else if (os === 'ios') {
            arch = 'arm64';
        } else if (os) {
            const combined = `${ua} ${plat}`.toLowerCase();
            if (/aarch64|arm64|armv8(?![l])/.test(combined)) {
                arch = 'arm64';
            } else if (/loongarch64|loong64/.test(combined)) {
                arch = 'loong64';
            } else if (/riscv64/.test(combined)) {
                arch = 'riscv64';
            } else if (/armv[567]|armv8l|armhf|armeabi/.test(combined)) {
                arch = 'arm';
            } else if (/x86_64|amd64|x64|win64|wow64/.test(combined)) {
                arch = 'amd64';
            } else if (/(?:^|\W)(?:i[3-6]86|x86)(?:\W|$)/.test(combined)) {
                arch = 'x86';
            }
        }

        return { os, arch, winVersion };
    }

    function ensureProfileInit() {
        if (cachedProfile) return cachedProfile;

        cachedProfile = detectPlatformSync();

        if (navigator.userAgentData && typeof navigator.userAgentData.getHighEntropyValues === 'function') {
            profileInitPromise = navigator.userAgentData
                .getHighEntropyValues(['architecture', 'bitness', 'platformVersion'])
                .then((info) => {
                    const archRaw = String(info.architecture || '').toLowerCase();
                    const bitness = String(info.bitness || '');
                    let refinedArch = cachedProfile.arch;
                    let refinedWinVersion = cachedProfile.winVersion;

                    if (archRaw.includes('arm')) {
                        refinedArch = bitness === '32' ? 'arm' : 'arm64';
                    } else if (archRaw === 'x86') {
                        refinedArch = bitness === '32' ? 'x86' : 'amd64';
                    }

                    if (cachedProfile.os === 'windows' && info.platformVersion) {
                        const major = parseInt(String(info.platformVersion).split('.')[0], 10);
                        if (!Number.isNaN(major) && major >= 1) {
                            refinedWinVersion = '10+';
                        }
                    }

                    const changed =
                        refinedArch !== cachedProfile.arch || refinedWinVersion !== cachedProfile.winVersion;
                    profileRefined = true;

                    if (changed) {
                        cachedProfile = { ...cachedProfile, arch: refinedArch, winVersion: refinedWinVersion };
                        updateModalDetectedLabel();
                        // 若此前已经自动滚过一次，不再强行二次抢滚，仅更新高亮与悬浮栏
                        if (isReleasePage()) scheduleScan(0);
                    } else if (!profileWaitTimedOut && isReleasePage()) {
                        scheduleScan(0);
                    }
                })
                .catch(() => {
                    profileRefined = true;
                    if (isReleasePage()) scheduleScan(0);
                });

            // 防止高熵值查询异常阻塞
            setTimeout(() => {
                if (!profileRefined) {
                    profileWaitTimedOut = true;
                    if (isReleasePage()) scheduleScan(0);
                }
            }, 120);
        } else {
            profileRefined = true;
        }

        return cachedProfile;
    }

    function getEffectiveProfiles() {
        const detected = ensureProfileInit();
        const detectedIsDesktop = isDesktopOs(detected.os);
        const detectedIsMobile = isMobileOs(detected.os);

        let desktop = null;
        if (userSettings.desktopOs !== 'off') {
            const os =
                userSettings.desktopOs !== 'auto'
                    ? userSettings.desktopOs
                    : detectedIsDesktop
                      ? detected.os
                      : '';
            if (os) {
                let arch;
                let reliesOnDetectedArch = false;
                if (userSettings.desktopArch !== 'auto') {
                    arch = userSettings.desktopArch;
                } else if (detectedIsDesktop) {
                    arch = detected.arch;
                    reliesOnDetectedArch = true;
                } else {
                    // 在移动设备上跨端预设桌面目标时，避免误用手机 ARM64 套入桌面 Windows/Linux
                    arch = os === 'darwin' ? 'unknown' : 'amd64';
                }
                const winVersion = os === 'windows' ? (detected.os === 'windows' ? detected.winVersion : '10+') : null;
                const isManual =
                    (userSettings.desktopOs !== 'auto' && userSettings.desktopOs !== detected.os) ||
                    userSettings.desktopArch !== 'auto';
                desktop = {
                    target: 'desktop',
                    os,
                    arch,
                    winVersion,
                    preferredFormat: userSettings.desktopFormat,
                    isManual,
                    reliesOnDetectedArch
                };
            }
        }

        let mobile = null;
        if (userSettings.mobileOs !== 'off') {
            const os =
                userSettings.mobileOs !== 'auto'
                    ? userSettings.mobileOs
                    : detectedIsMobile
                      ? detected.os
                      : '';
            if (os) {
                let arch;
                let reliesOnDetectedArch = false;
                if (userSettings.mobileArch !== 'auto') {
                    arch = userSettings.mobileArch;
                } else if (os === 'ios') {
                    arch = 'arm64';
                } else if (detectedIsMobile && detected.os === os) {
                    arch = detected.arch;
                    reliesOnDetectedArch = true;
                } else {
                    // 在桌面设备上跨端预设 Android 时，现代手机普遍为 arm64-v8a，避免误用桌面 amd64
                    arch = 'arm64';
                }
                const isManual =
                    (userSettings.mobileOs !== 'auto' && userSettings.mobileOs !== detected.os) ||
                    userSettings.mobileArch !== 'auto';
                mobile = {
                    target: 'mobile',
                    os,
                    arch,
                    winVersion: null,
                    preferredFormat: 'auto',
                    isManual,
                    reliesOnDetectedArch
                };
            }
        }

        return {
            desktop,
            mobile,
            isDual: Boolean(desktop && mobile),
            detected
        };
    }

    // ═══════════════════════════════════════════════════════════
    // §2  文件名语义识别与分层排序模型（全预编译正则）
    // ═══════════════════════════════════════════════════════════

    const IGNORED_EXT_RE =
        /\.(?:sha(?:1|256|384|512)(?:sums?)?|md5(?:sums?)?|b2sums?|checksums?|asc|sig|sigstore|minisig|minisign|gpg|pgp|txt|md|json|jsonl|ya?ml|xml|toml|dgst|sbom|spdx|pem|crt|cer|key|pub|blockmap|zsync|pdb|dsym|sym|log|map|torrent|provenance|attestation|nupkg|aab|so(?:\.\d+)*|dylib|dll|lib|a|o|obj|buildinfo|changes|flatpakref|flatpakrepo|whl|egg|gem|crate|pom|aar)$/i;

    const IGNORED_COMPOUND_EXT_RE =
        /\.(?:dsym|pdb|debug(?:info)?|symbols?)\.(?:zip|tar(?:\.[a-z0-9]+)?|tgz|7z)$|\.(?:nsis|msi)\.zip$|\.(?:sigstore\.bundle|intoto\.jsonl|d\.ts)$/i;

    const IGNORED_NAME_RE =
        /(?:^|[-_.\s])(?:source\s*code|checksums?|sha(?:1|256|384|512)sums?|shasums?|md5sums?|b2sums?|release[-_]?notes|changelog)(?:[-_.\s]|$)|^RELEASES$/i;

    const IGNORED_NON_APP_TOKEN_RE =
        /(?:^|[-_.])(?:src|sources?|symbols?|debuginfo|dsym|pdb|devel|headers|unstripped|javadoc)(?:[-_.]|$)/i;

    const SIMULATOR_TOKEN_RE = /(?:^|[-_.])(?:iphonesimulator|ios[-_]?sim|simulator)(?:[-_.]|$)/i;

    const MAC_UPDATER_BUNDLE_EXT_RE = /\.app\.tar\.gz$/i;
    const LINUX_UPDATER_BUNDLE_EXT_RE = /\.appimage\.tar\.gz$/i;

    const EMBEDDED_EXT_OS_RULES = [
        { os: 'windows', re: /\.(?:exe|msi|msix|appx)\.(?:zip|7z|rar|gz|xz|tar\.[a-z0-9]+)$/i },
        { os: 'darwin',  re: /\.(?:dmg|pkg|mpkg|app)\.(?:zip|7z|tar(?:\.[a-z0-9]+)?|tgz)$/i },
        { os: 'linux',   re: /\.(?:appimage|deb|rpm)\.(?:zip|7z|tar(?:\.[a-z0-9]+)?|tgz|gz|xz)$/i }
    ];

    const OS_EXCLUSIVE_EXTS = {
        windows: ['.msi', '.msix', '.msixbundle', '.appx', '.appxbundle', '.exe'],
        darwin:  ['.dmg', '.pkg', '.mpkg'],
        linux:   [
            '.deb', '.rpm', '.appimage', '.flatpak', '.snap', '.run',
            '.pkg.tar.zst', '.pkg.tar.xz', '.pkg.tar.gz', '.xbps', '.eopkg'
        ],
        android: ['.apk'],
        ios:     ['.ipa']
    };

    const UNIVERSAL_ARCHIVE_EXTS = [
        '.zip', '.7z', '.rar',
        '.tar.gz', '.tgz', '.tar.xz', '.txz', '.tar.bz2', '.tbz2', '.tar.zst', '.tzst', '.tar.lz4',
        '.gz', '.xz', '.bz2', '.zst'
    ];

    const SPECIAL_PLUGIN_EXTS = ['.vsix'];

    const B = '(?:^|[-_.+\\s()\\[\\]])';
    const E = '(?=[-_+\\s.()\\[\\]]|$)';

    // 先识别明确的工具链 Target Triple，避免 linux-android / apple-ios 互相冲突
    const TARGET_TRIPLE_OS_RULES = [
        { os: 'android', re: new RegExp(`${B}linux[-_]android(?:eabi)?\\d*${E}`, 'i') },
        { os: 'ios',     re: new RegExp(`${B}apple[-_]ios${E}`, 'i') },
        { os: 'darwin',  re: new RegExp(`${B}apple[-_]darwin\\d*${E}`, 'i') },
        { os: 'windows', re: new RegExp(`${B}(?:pc[-_])?windows[-_](?:msvc|gnu|gnullvm)${E}`, 'i') },
        { os: 'linux',   re: new RegExp(`${B}(?:unknown[-_])?linux[-_](?:gnu|musl|uclibc)[a-z0-9]*${E}`, 'i') }
    ];

    // 平台文本关键词（覆盖 musllinux / manylinux / mas / winarm64 等真实仓库常见变体）
    const OS_TEXT_PATTERNS = {
        android: new RegExp(`${B}android(?:\\d+)?${E}`, 'ig'),
        ios:     new RegExp(`${B}(?:ios|iphoneos|ipad)${E}`, 'ig'),
        darwin:  new RegExp(`${B}(?:(?:macos|macosx|mac[-_]?os|darwin|osx)(?:\\d+)?|mac(?:64|32)?|mas|apple[-_]?silicon)${E}`, 'ig'),
        linux:   new RegExp(`${B}(?:(?:musllinux|manylinux|gnulinux|linux|ubuntu|debian|fedora|redhat|centos|archlinux|manjaro|alpine|opensuse|rhel|suse)(?:\\d+(?:\\.\\d+)?)?|appimage|flatpak|snap|musl|glibc)${E}`, 'ig'),
        windows: new RegExp(`${B}(?:(?:windows|win)(?:arm64|x64|x86|64|32|11|10|8|7|xp)?|msvc|mingw64|mingw32|mingw|cygwin)${E}`, 'ig'),
        other:   new RegExp(`${B}(?:(?:freebsd|openbsd|netbsd|dragonfly|solaris|illumos|sunos|aix|plan9|ohos|harmonyos)(?:\\d+)?|wasm32|wasm|wasi)${E}`, 'ig')
    };

    // 预编译架构识别正则（区分强显式 ABI 与弱位数推断）
    const ARCH_UNIVERSAL_RE = new RegExp(`${B}(?:universal2?|all[-_]?arch|multiarch)${E}`, 'i');
    const ARCH_ARM64_STRICT_RE = new RegExp(`${B}(?:arm64|aarch64|armv8(?![lL])(?:[a-z0-9-]*)?|arm64[-_]v8a|arm64e|apple[-_]?silicon|winarm64)${E}`, 'i');
    const ARCH_ARM64EC_RE = new RegExp(`${B}arm64ec${E}`, 'i');
    const ARCH_MAC_M_CHIP_RE = new RegExp(`${B}m\\d+${E}`, 'i');
    const ARCH_AMD64_STRICT_RE = new RegExp(`${B}(?:x86[-_.]?64|amd64|x64|winx64)${E}`, 'i');
    const ARCH_MAC_INTEL_RE = new RegExp(`${B}intel${E}`, 'i');
    const ARCH_OS_64_RE = new RegExp(`${B}(?:windows|win|linux|macos|macosx|darwin|osx|mac)[-_]?64${E}`, 'i');
    const ARCH_64BIT_RE = new RegExp(`${B}64[-_]?bit${E}`, 'i');
    const ARCH_ARM32_STRICT_RE = new RegExp(`${B}(?:armv[567][a-z0-9-]*|armv8l|armhfp|armhf|armel|armeabi[a-z0-9-]*|arm32)${E}`, 'i');
    const ARCH_ARM_BARE_RE = new RegExp(`${B}arm${E}`, 'i');
    const ARCH_X86_STRICT_RE = new RegExp(`${B}(?:i[3456]86|ia32|x32|winx86|x86(?![-_.]?64))${E}`, 'i');
    const ARCH_OS_32_RE = new RegExp(`${B}(?:windows|win|linux)[-_]?32${E}`, 'i');
    const ARCH_32BIT_RE = new RegExp(`${B}32[-_]?bit${E}`, 'i');
    const ARCH_386_RE = /(?:^|[-_.])386(?=[-_.]|$)/i;
    const ARCH_WIN32_RE = new RegExp(`${B}win32${E}`, 'i');
    const ARCH_LOONG64_RE = new RegExp(`${B}(?:loong64|loongarch64)${E}`, 'i');
    const ARCH_RISCV64_RE = new RegExp(`${B}riscv64(?:gc)?${E}`, 'i');
    const ARCH_EXOTIC_RE = new RegExp(`${B}(?:ppc64le|ppc64el|ppc64|powerpc64le|powerpc64|powerpc|s390x|mips64el|mips64|mipsle|mips|sparc64|sparc|ia64|riscv32|hppa|m68k|sh4)${E}`, 'i');

    // 允许出现在无扩展名二进制末尾的点分令牌（如 tool-linux.arm64 / tool.linux.amd64 / tool-linux.386）
    const BARE_BINARY_DOT_TOKEN_RE =
        /^(?:v?\d+|amd64|x64|x86_64|x86|386|i[3-6]86|arm64|aarch64|arm64e|arm32|arm|armv[5678][a-z0-9]*|armhf|armhfp|armel|loong64|loongarch64|riscv64(?:gc)?|universal2?|linux|musllinux|manylinux\d*|darwin|macos|macosx|osx|musl|gnu|glibc|static|bin)$/i;

    // 常见辅助组件前缀（仅当仓库名本身不含该词时降级，不全局误杀独立仓库）
    const AUXILIARY_PREFIX_RE =
        /^(chromedriver|geckodriver|edgedriver|mksnapshot|ffmpeg|ffprobe|ffplay|libffmpeg|xcache|hunspell|dsym|symbols|minidump|crashpad)(?:[-_.]|$)/i;

    const GENERIC_REPO_PREFIX_RE = /^(?:app|cli|tool|tools|build|builds|release|releases|desktop|client|server|core|pkg|bin)$/i;

    const WIN_SETUP_RE = /(?:^|[-_.])(?:setup|installer)(?:[-_.]|$)/i;
    const WIN_LEGACY_RE = /(?:^|[-_.])(?:win7|win8|winxp|xp|vista|legacy)(?:[-_.]|$)/i;
    const WIN_CLI_RE = /(?:^|[-_.])(?:cli|headless|server|minimal)(?:[-_.]|$)/i;
    const PORTABLE_TOKEN_RE = /(?:^|[-_.])(?:portable|green|standalone|no[-_]?install)(?:[-_.]|$)/i;
    const LINUX_MUSL_RE = /(?:^|[-_.])(?:musl|musllinux)(?:[-_.]|$)/i;
    const ANDROID_FOSS_RE = /(?:^|[-_.])foss(?:[-_.]|$)/i;
    const FALLBACK_VARIANT_RE =
        /(?:^|[-_.+])(?:no[-_]?impeller|no[-_]?gpu|no[-_]?hwaccel|software|compat|fallback|safe[-_]?mode)(?:[-_.+]|$)/i;
    const DEBUG_BUILD_RE = /(?:^|[-_.])(?:debug|dbg|asan|tsan|ubsan)(?:[-_.]|$)/i;
    const SDK_TOKEN_RE = /(?:^|[-_.])sdk(?:[-_.]|$)/i;
    const DEV_PRERELEASE_RE = /\d+(?:\.\d+)+[-.]dev(?:\.\d+|\d+)?(?:[-_.]|$)/i;
    const DEV_STANDALONE_RE = /(?:^|[-_.])dev(?:[-_.]|$)/i;
    const TAR_LIKE_RE = /\.(?:tar(?:\.[a-z0-9]+)?|tgz|txz|tbz2|tzst|gz|xz|bz2|zst)$/i;
    const ARCH_LINUX_PKG_RE = /\.pkg\.tar\.(?:zst|xz|gz)$/i;

    // 识别文件名中是否包含软件版本号（先剔除扩展名、架构代号与系统/发行版/运行时版本号，避免误判）
    const VERSION_STRIP_EXT_RE =
        /(?:\.(?:pkg\.tar\.(?:zst|xz|gz)|tar\.(?:gz|xz|bz2|zst|lz4)|appimage|msixbundle|appxbundle|flatpak|msix|appx|msi|exe|dmg|pkg|mpkg|deb|rpm|snap|run|apk|ipa|zip|7z|rar|tgz|txz|tbz2|tzst|gz|xz|bz2|zst|xbps|eopkg|vsix))+$/i;
    const VERSION_ARCH_NUM_RE =
        /(?:^|[-_.+\s()[\]])(?:armv\d+[a-z0-9]*|arm64[-_]?v8[a-z0-9]*|armeabi[-_]?v7[a-z0-9]*|x86[-_.]?64|i[3-6]86|win(?:32|64))(?=[-_+.\s()[\]]|$)/gi;
    const VERSION_OS_TIGHT_NUM_RE =
        /(?:^|[-_.+\s()[\]])(?:windows|win|macos|macosx|mac[-_]?os|osx|darwin|android|ios|linux|manylinux|musllinux)\d+(?:\.\d+)*(?=[-_+.\s()[\]]|$)/gi;
    const VERSION_DISTRO_LIB_NUM_RE =
        /(?:^|[-_.+\s()[\]])(?:ubuntu|debian|fedora|redhat|centos|rhel|alpine|opensuse|suse|glibc|musl|qt|gtk|cuda|cudnn|rocm|dotnet|jdk|jre|python|py|llvm|gcc|clang|abi|api|ndk)(?:[-_.]?\d+(?:\.\d+)?)(?=[-_+.\s()[\]]|$)/gi;
    const VERSION_SEMVER_RE = /(?:^|[-_.+\s()[\]])v?\d+\.\d+(?:\.\d+)*(?=[-_+.\s()[\]]|$)/i;
    const VERSION_CALVER_RE = /(?:^|[-_.+\s()[\]])(?:19|20)\d{2}[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])(?=[-_+.\s()[\]]|$)/;
    const VERSION_MAJOR_V_RE = /(?:^|[-_.+\s()[\]])v\d+(?=[-_+.\s()[\]]|$)/i;

    const MAX_ALT_HIGHLIGHTS = 5;

    function hasSoftwareVersion(filename) {
        if (!filename) return 0;
        const stem = filename.replace(VERSION_STRIP_EXT_RE, '');
        const cleaned = stem
            .replace(VERSION_ARCH_NUM_RE, ' ')
            .replace(VERSION_OS_TIGHT_NUM_RE, ' ')
            .replace(VERSION_DISTRO_LIB_NUM_RE, ' ');
        if (VERSION_SEMVER_RE.test(cleaned) || VERSION_CALVER_RE.test(cleaned) || VERSION_MAJOR_V_RE.test(cleaned)) {
            return 1;
        }
        return 0;
    }

    function detectExclusiveExtOs(lower) {
        for (const [osKey, exts] of Object.entries(OS_EXCLUSIVE_EXTS)) {
            if (exts.some((ext) => lower.endsWith(ext))) {
                return osKey;
            }
        }
        return null;
    }

    function detectEmbeddedExtOs(lower) {
        for (const rule of EMBEDDED_EXT_OS_RULES) {
            if (rule.re.test(lower)) return rule.os;
        }
        return null;
    }

    function isBareBinaryCandidate(lower) {
        const lastDot = lower.lastIndexOf('.');
        if (lastDot <= 0) return true;
        const tail = lower.slice(lastDot + 1);
        if (/[-_\s]/.test(tail)) return true;
        if (BARE_BINARY_DOT_TOKEN_RE.test(tail)) return true;
        return false;
    }

    function detectOsTextPositions(filename) {
        const positions = new Map();
        for (const [osKey, regex] of Object.entries(OS_TEXT_PATTERNS)) {
            regex.lastIndex = 0;
            let lastIdx = -1;
            let firstIdx = -1;
            let match;
            while ((match = regex.exec(filename)) !== null) {
                const start = match.index;
                if (firstIdx < 0) firstIdx = start;
                lastIdx = start;
                if (match.index === regex.lastIndex) regex.lastIndex++;
            }
            if (lastIdx >= 0) {
                positions.set(osKey, { firstIdx, lastIdx });
            }
        }
        return positions;
    }

    function resolveFileOs(filename, lower, targetOs) {
        const extOs = detectExclusiveExtOs(lower);
        if (extOs) {
            return {
                status: extOs === targetOs ? 'explicit-target' : 'explicit-other',
                effectiveOs: extOs,
                isOsExclusiveExt: extOs === targetOs
            };
        }

        const embeddedOs = detectEmbeddedExtOs(lower);
        if (embeddedOs) {
            return {
                status: embeddedOs === targetOs ? 'explicit-target' : 'explicit-other',
                effectiveOs: embeddedOs,
                isOsExclusiveExt: false
            };
        }

        for (const rule of TARGET_TRIPLE_OS_RULES) {
            if (rule.re.test(filename)) {
                return {
                    status: rule.os === targetOs ? 'explicit-target' : 'explicit-other',
                    effectiveOs: rule.os,
                    isOsExclusiveExt: false
                };
            }
        }

        const positions = detectOsTextPositions(filename);
        if (positions.size === 0) {
            return { status: 'unknown-os', effectiveOs: targetOs, isOsExclusiveExt: false };
        }

        if (positions.size === 1) {
            const [onlyOs] = positions.keys();
            return {
                status: onlyOs === targetOs ? 'explicit-target' : 'explicit-other',
                effectiveOs: onlyOs,
                isOsExclusiveExt: false
            };
        }

        // 多 OS 关键词冲突：仅当其他 OS 出现在开头软件名区域且目标 OS 明显位于后段平台后缀时放行
        if (!positions.has(targetOs)) {
            return { status: 'explicit-other', effectiveOs: '', isOsExclusiveExt: false };
        }

        const targetPos = positions.get(targetOs).lastIdx;
        const prefixBoundary = Math.min(Math.floor(filename.length * 0.45), 24);
        for (const [otherOs, pos] of positions.entries()) {
            if (otherOs === targetOs) continue;
            // 其他 OS 在目标 OS 之后，或紧贴目标 OS（非前缀产品名，如 tool-linux-windows-x64.zip），判定为不可信冲突
            if (pos.lastIdx >= targetPos || pos.lastIdx > prefixBoundary || targetPos - pos.lastIdx < 8) {
                return { status: 'explicit-other', effectiveOs: '', isOsExclusiveExt: false };
            }
        }

        return { status: 'explicit-target', effectiveOs: targetOs, isOsExclusiveExt: false };
    }

    function detectFileArch(filename, effectiveOs) {
        const isMacFile = effectiveOs === 'darwin';
        const isAndroidFile = effectiveOs === 'android';
        const isWinFile = effectiveOs === 'windows';

        const isUniversal = ARCH_UNIVERSAL_RE.test(filename);
        const isLoong64 = ARCH_LOONG64_RE.test(filename);
        const isRiscv64 = ARCH_RISCV64_RE.test(filename);
        const isOtherExotic = ARCH_EXOTIC_RE.test(filename);
        const isArm64Ec = ARCH_ARM64EC_RE.test(filename);

        const isStrictAmd64 =
            ARCH_AMD64_STRICT_RE.test(filename) || (isMacFile && ARCH_MAC_INTEL_RE.test(filename));
        const isStrictArm64 =
            ARCH_ARM64_STRICT_RE.test(filename) ||
            (isWinFile && isArm64Ec) ||
            (isMacFile && ARCH_MAC_M_CHIP_RE.test(filename));
        const isStrictArm32 = ARCH_ARM32_STRICT_RE.test(filename);
        const isStrictX86 = ARCH_X86_STRICT_RE.test(filename) || ARCH_386_RE.test(filename);

        const hasAnyStrictArch =
            isStrictAmd64 || isStrictArm64 || isStrictArm32 || isStrictX86 || isLoong64 || isRiscv64 || isOtherExotic;

        const has64Bit = ARCH_64BIT_RE.test(filename);
        const has32Bit = ARCH_32BIT_RE.test(filename);
        const hasOs64 = ARCH_OS_64_RE.test(filename);
        const hasOs32 = ARCH_OS_32_RE.test(filename);

        // 弱推断仅在不存在更明确的显式 ABI 时生效，防止 armeabi-v7a-64bit 或 win64-arm64 交叉污染
        const isArm64 = isStrictArm64;
        const isAndroidGeneric64 = isAndroidFile && !hasAnyStrictArch && has64Bit;

        const isAmd64 =
            isStrictAmd64 || (!hasAnyStrictArch && !isAndroidFile && (hasOs64 || has64Bit));

        const isArm32 =
            isStrictArm32 ||
            (isAndroidFile && !hasAnyStrictArch && has32Bit) ||
            (!hasAnyStrictArch && !isAmd64 && !isArm64 && !isUniversal && ARCH_ARM_BARE_RE.test(filename));

        const hasWin32Only =
            !hasAnyStrictArch &&
            !isAmd64 &&
            !isArm64 &&
            !isUniversal &&
            !isArm32 &&
            ARCH_WIN32_RE.test(filename);

        const isX86 =
            isStrictX86 ||
            (!hasAnyStrictArch && !isAndroidFile && !isAmd64 && !isArm32 && (hasOs32 || has32Bit)) ||
            hasWin32Only;

        // 检测互斥架构冲突（非 universal 且非 macOS 双架构包时视为冲突）
        const explicitArchCount = [isStrictAmd64, isStrictArm64, isStrictArm32, isStrictX86, isLoong64, isRiscv64].filter(
            Boolean
        ).length;
        const isMacDualArch = isMacFile && explicitArchCount === 2 && isStrictAmd64 && isStrictArm64;
        const hasConflictingArch = explicitArchCount > 1 && !isUniversal && !isMacDualArch;

        return {
            isUniversal: isUniversal || isMacDualArch,
            isArm64,
            isAndroidGeneric64,
            isAmd64,
            isArm32,
            isX86,
            isLoong64,
            isRiscv64,
            isOtherExotic,
            isArm64Ec,
            hasConflictingArch
        };
    }

    function normalizeNameForPrefix(str) {
        return String(str || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '');
    }

    function computeRepoRelevance(filename, repoName) {
        const lower = filename.toLowerCase();
        const normRepo = normalizeNameForPrefix(repoName);
        const normFile = normalizeNameForPrefix(filename);

        let matchesRepoPrefix = 0;
        if (normRepo.length >= 3 && normFile.startsWith(normRepo)) {
            matchesRepoPrefix = 1;
        } else if (repoName) {
            const parts = String(repoName).toLowerCase().split(/[-_.]+/).filter(Boolean);
            if (parts.length >= 2) {
                const stemTwo = parts.slice(0, 2).join('');
                if (stemTwo.length >= 4 && normFile.startsWith(stemTwo)) {
                    matchesRepoPrefix = 1;
                }
            }
            if (!matchesRepoPrefix) {
                const firstToken = parts[0] || '';
                if (
                    firstToken.length >= 4 &&
                    !GENERIC_REPO_PREFIX_RE.test(firstToken) &&
                    new RegExp(`^${firstToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[-_.]|\\d|$)`, 'i').test(lower)
                ) {
                    matchesRepoPrefix = 1;
                }
            }
        }

        let isNotAuxiliary = 1;
        if (!matchesRepoPrefix) {
            const auxMatch = lower.match(AUXILIARY_PREFIX_RE);
            if (auxMatch) {
                const auxWord = normalizeNameForPrefix(auxMatch[1]);
                if (auxWord && !normRepo.includes(auxWord)) {
                    isNotAuxiliary = 0;
                }
            }
        }

        return { isNotAuxiliary, matchesRepoPrefix };
    }

    function evaluateAsset(filename, profile, repoName = '') {
        if (!filename || !profile || !profile.os) return null;
        const lower = filename.toLowerCase();

        if (IGNORED_EXT_RE.test(lower)) return null;
        if (IGNORED_COMPOUND_EXT_RE.test(lower)) return null;
        if (IGNORED_NAME_RE.test(lower)) return null;
        if (IGNORED_NON_APP_TOKEN_RE.test(lower)) return null;
        if (SIMULATOR_TOKEN_RE.test(lower)) return null;

        const isMacUpdater = MAC_UPDATER_BUNDLE_EXT_RE.test(lower);
        const isLinuxUpdater = LINUX_UPDATER_BUNDLE_EXT_RE.test(lower);
        if (isMacUpdater && profile.os !== 'darwin') return null;
        if (isLinuxUpdater && profile.os !== 'linux') return null;

        const osResolution = resolveFileOs(filename, lower, profile.os);
        if (osResolution.status === 'explicit-other') return null;

        const isOsExclusiveExt = osResolution.isOsExclusiveExt;
        const isUpdater = isMacUpdater || isLinuxUpdater;
        const isPlugin = SPECIAL_PLUGIN_EXTS.some((ext) => lower.endsWith(ext));
        const isUniversalArchive = !isUpdater && !isPlugin && UNIVERSAL_ARCHIVE_EXTS.some((ext) => lower.endsWith(ext));

        const hasExplicitTargetOs =
            osResolution.status === 'explicit-target' || isMacUpdater || isLinuxUpdater;

        const isBareBinary =
            !isOsExclusiveExt &&
            !isUniversalArchive &&
            !isUpdater &&
            !isPlugin &&
            (profile.os === 'linux' || profile.os === 'darwin') &&
            hasExplicitTargetOs &&
            isBareBinaryCandidate(lower);

        if (!isOsExclusiveExt && !isUniversalArchive && !isBareBinary && !isUpdater && !isPlugin) {
            return null;
        }

        const archInfo = detectFileArch(filename, osResolution.effectiveOs || profile.os);
        if (archInfo.isOtherExotic || archInfo.hasConflictingArch) return null;
        if (archInfo.isLoong64 && profile.arch !== 'loong64') return null;
        if (archInfo.isRiscv64 && profile.arch !== 'riscv64') return null;
        if (archInfo.isArm64Ec && (profile.os !== 'windows' || profile.arch !== 'arm64')) return null;

        const hasAnyArchTag =
            archInfo.isUniversal ||
            archInfo.isArm64 ||
            archInfo.isAndroidGeneric64 ||
            archInfo.isAmd64 ||
            archInfo.isArm32 ||
            archInfo.isX86 ||
            archInfo.isLoong64 ||
            archInfo.isRiscv64;

        // 无 OS 信息且仅有 universal 或无任何架构标签的压缩包不可靠，直接排除
        if (!hasExplicitTargetOs && !isOsExclusiveExt) {
            if (!hasAnyArchTag || archInfo.isUniversal) {
                return null;
            }
            // Windows 上未标 OS 的 tar/gz/xz 归档极少是 Windows 安装包
            if (profile.os === 'windows' && TAR_LIKE_RE.test(lower)) {
                return null;
            }
        }

        let archTier = 0;
        let isExactArch = false;

        if (profile.arch === 'unknown') {
            // 未知架构下优先通用包，其次无架构包，再其次常见架构（保持低置信度）
            if (archInfo.isUniversal) archTier = 4;
            else if (!hasAnyArchTag) archTier = 3;
            else if (
                (profile.os === 'android' && (archInfo.isArm64 || archInfo.isAndroidGeneric64)) ||
                (profile.os !== 'android' && (archInfo.isAmd64 || archInfo.isArm64))
            ) {
                archTier = 2;
            } else {
                return null;
            }
        } else {
            isExactArch =
                (profile.arch === 'amd64' && archInfo.isAmd64) ||
                (profile.arch === 'arm64' && archInfo.isArm64) ||
                (profile.arch === 'x86' && archInfo.isX86) ||
                (profile.arch === 'arm' && archInfo.isArm32) ||
                (profile.arch === 'loong64' && archInfo.isLoong64) ||
                (profile.arch === 'riscv64' && archInfo.isRiscv64);

            if (isExactArch) {
                archTier = 4;
            } else if (archInfo.isUniversal) {
                archTier = 3;
            } else if (profile.os === 'android' && profile.arch === 'arm64' && archInfo.isAndroidGeneric64) {
                // Android 仅标注 64bit 时弱于明确 arm64-v8a，强于 arm32
                archTier = 3;
            } else if (!hasAnyArchTag) {
                // 桌面 ARM64 遇到未标注架构的包时（通常为 x64），放至较低档，让显式 arm64 压缩包胜出
                if (profile.arch === 'arm64' && profile.os !== 'android' && profile.os !== 'ios') {
                    archTier = 2;
                } else {
                    archTier = 2;
                }
            } else if (
                (profile.os === 'windows' && profile.arch === 'amd64' && archInfo.isX86) ||
                (profile.os === 'windows' && profile.arch === 'arm64' && (archInfo.isAmd64 || archInfo.isX86)) ||
                (profile.os === 'darwin' && profile.arch === 'arm64' && archInfo.isAmd64) ||
                (profile.os === 'android' && profile.arch === 'arm64' && archInfo.isArm32)
            ) {
                archTier = 1;
            } else {
                return null;
            }
        }

        // 区分用途与构建稳定性档位，禁止调试/开发/更新器包靠扩展名压过正式包
        const isRealApp = !isUpdater && !isPlugin ? 1 : 0;
        const isDebugBuild = DEBUG_BUILD_RE.test(lower);
        const isSdkBuild = SDK_TOKEN_RE.test(lower);
        const isStandaloneDev = DEV_STANDALONE_RE.test(lower) && !DEV_PRERELEASE_RE.test(lower);
        const isFallbackVariant = FALLBACK_VARIANT_RE.test(lower);
        const isLegacyWin = profile.os === 'windows' && profile.winVersion === '10+' && WIN_LEGACY_RE.test(lower);

        let buildTier = 3;
        if (isDebugBuild) buildTier = 0;
        else if (isSdkBuild || isStandaloneDev || isLegacyWin) buildTier = 1;
        else if (isFallbackVariant) buildTier = 2;

        // 格式分（仅在同档位内比较安装包格式和用户格式偏好）
        let formatScore = 0;
        if (isOsExclusiveExt) formatScore += 50;
        else if (isUniversalArchive) formatScore += 30;
        else if (isBareBinary) formatScore += 22;
        else formatScore += 10;

        if (profile.os === 'windows') {
            if (lower.endsWith('.exe')) formatScore += 10;
            else if (lower.endsWith('.msi')) formatScore += 8;
            if (WIN_SETUP_RE.test(lower)) formatScore += 6;
            if (WIN_CLI_RE.test(lower)) formatScore -= 10;
            if (profile.arch === 'arm64' && archInfo.isAmd64 && !isExactArch) formatScore += 6;
        } else if (profile.os === 'darwin') {
            if (lower.endsWith('.dmg')) formatScore += 12;
            else if (lower.endsWith('.pkg')) formatScore += 8;
        } else if (profile.os === 'linux') {
            if (lower.endsWith('.appimage')) formatScore += 10;
            else if (lower.endsWith('.deb')) formatScore += 8;
            else if (lower.endsWith('.rpm')) formatScore += 6;
            if (LINUX_MUSL_RE.test(lower)) formatScore -= 4;
        } else if (profile.os === 'android') {
            if (lower.endsWith('.apk')) formatScore += 12;
            if (ANDROID_FOSS_RE.test(lower)) formatScore -= 2;
        }

        const pref = profile.preferredFormat || 'auto';
        if (pref === 'installer' && isOsExclusiveExt) formatScore += 25;
        else if (pref === 'portable' && isUniversalArchive) {
            formatScore += PORTABLE_TOKEN_RE.test(lower) ? 45 : 38;
        } else if (pref === 'portable' && PORTABLE_TOKEN_RE.test(lower)) {
            formatScore += 20;
        } else if (pref === 'deb' && profile.os === 'linux' && lower.endsWith('.deb')) formatScore += 25;
        else if (pref === 'rpm' && profile.os === 'linux' && lower.endsWith('.rpm')) formatScore += 25;
        else if (pref === 'appimage' && profile.os === 'linux' && lower.endsWith('.appimage')) formatScore += 25;
        else if (pref === 'pkg_tar' && profile.os === 'linux' && ARCH_LINUX_PKG_RE.test(lower)) formatScore += 25;
        else if (pref === 'flatpak' && profile.os === 'linux' && (lower.endsWith('.flatpak') || lower.endsWith('.snap'))) {
            formatScore += 25;
        } else if (pref === 'bare' && isBareBinary) formatScore += 45;

        const osConfidence = hasExplicitTargetOs ? 2 : 1;
        const { isNotAuxiliary, matchesRepoPrefix } = computeRepoRelevance(filename, repoName);
        const hasVersion = hasSoftwareVersion(filename);

        // 综合标量分（用于兼容调试展示）
        const score =
            osConfidence * 1000 +
            isRealApp * 500 +
            buildTier * 150 +
            isNotAuxiliary * 120 +
            archTier * 80 +
            formatScore +
            matchesRepoPrefix * 5 +
            hasVersion * 2;

        return {
            filename,
            osConfidence,
            isRealApp,
            buildTier,
            isNotAuxiliary,
            matchesRepoPrefix,
            hasVersion,
            archTier,
            formatScore,
            isUniversal: archInfo.isUniversal,
            isExactArch,
            isOsExclusiveExt,
            isUniversalArchive,
            score
        };
    }

    function compareEvaluations(a, b) {
        return (
            b.osConfidence - a.osConfidence ||
            b.isRealApp - a.isRealApp ||
            b.buildTier - a.buildTier ||
            b.isNotAuxiliary - a.isNotAuxiliary ||
            b.archTier - a.archTier ||
            b.formatScore - a.formatScore ||
            b.matchesRepoPrefix - a.matchesRepoPrefix ||
            b.hasVersion - a.hasVersion ||
            a.filename.length - b.filename.length
        );
    }

    function calculateScore(filename, profile, repoName = '') {
        const ev = evaluateAsset(filename, profile, repoName);
        return ev ? ev.score : -1;
    }

    // ═══════════════════════════════════════════════════════════
    // §3  顶部居中悬浮栏、高亮样式与独立设置弹窗
    // ═══════════════════════════════════════════════════════════

    const STYLE_ID = 'gh-release-smart-highlighter-style';
    const MODAL_STYLE_ID = 'gh-release-smart-modal-style';
    const NAV_BAR_ID = 'gh-release-smart-nav';
    const SETTINGS_MODAL_ID = 'gh-release-smart-settings-modal';

    const ICON_DESKTOP_SVG =
        '<svg class="gh-rsh-icon" viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M1.75 2h12.5c.966 0 1.75.784 1.75 1.75v7.5A1.75 1.75 0 0 1 14.25 13H9.5v1.5h2.25a.75.75 0 0 1 0 1.5h-7.5a.75.75 0 0 1 0-1.5H6.5V13H1.75A1.75 1.75 0 0 1 0 11.25v-7.5C0 2.784.784 2 1.75 2Zm0 1.5a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h12.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25H1.75Z"/></svg>';
    const ICON_MOBILE_SVG =
        '<svg class="gh-rsh-icon" viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M4.75 0h6.5C12.216 0 13 .784 13 1.75v12.5A1.75 1.75 0 0 1 11.25 16h-6.5A1.75 1.75 0 0 1 3 14.25V1.75C3 .784 3.784 0 4.75 0Zm0 1.5a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h6.5a.25.25 0 0 0 .25-.25V1.75a.25.25 0 0 0-.25-.25h-6.5ZM7 12.25a.75.75 0 0 1 .75-.75h.5a.75.75 0 0 1 0 1.5h-.5a.75.75 0 0 1-.75-.75Z"/></svg>';

    function formatProfileLabel(profile, { includeManualTag = false } = {}) {
        if (!profile || !profile.os) return '未知系统';
        const osNames = {
            windows: 'Windows',
            darwin: 'macOS',
            linux: 'Linux',
            android: 'Android',
            ios: 'iOS'
        };
        const archNames = {
            amd64: 'x64',
            arm64: 'ARM64',
            x86: 'x86 (32-bit)',
            arm: 'ARM32',
            loong64: 'LoongArch64',
            riscv64: 'RISC-V 64',
            unknown: '(架构待确认)'
        };
        const osText = osNames[profile.os] || profile.os;
        const archText = archNames[profile.arch] || '';
        const base = `${osText} ${archText}`.trim();
        return includeManualTag && profile.isManual ? `${base} · 手动` : base;
    }

    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            .gh-rsh-best {
                position: relative !important;
                background-color: var(--bgColor-success-muted, rgba(46, 160, 67, 0.15)) !important;
                box-shadow: inset 4px 0 0 0 var(--fgColor-success, #2da44e), 0 0 0 1px var(--borderColor-success-emphasis, rgba(46, 160, 67, 0.45)) !important;
                border-radius: 6px !important;
                transition: background-color 0.25s ease, box-shadow 0.25s ease !important;
            }
            .gh-rsh-best a[href*="/releases/download/"],
            .gh-rsh-alt a[href*="/releases/download/"],
            .gh-rsh-mobile-best a[href*="/releases/download/"],
            .gh-rsh-mobile-alt a[href*="/releases/download/"] {
                min-width: 0;
                overflow-wrap: anywhere;
            }
            .gh-rsh-best a[href*="/releases/download/"] {
                font-weight: 600 !important;
                color: var(--fgColor-success, #1a7f37) !important;
            }
            .gh-rsh-alt {
                position: relative !important;
                background-color: var(--bgColor-accent-muted, rgba(56, 139, 253, 0.10)) !important;
                box-shadow: inset 3px 0 0 0 var(--fgColor-accent, #0969da) !important;
            }
            .gh-rsh-mobile-best {
                position: relative !important;
                background-color: var(--bgColor-done-muted, rgba(130, 80, 223, 0.14)) !important;
                box-shadow: inset 4px 0 0 0 var(--fgColor-done, #8250df), 0 0 0 1px var(--borderColor-done-emphasis, rgba(130, 80, 223, 0.45)) !important;
                border-radius: 6px !important;
                transition: background-color 0.25s ease, box-shadow 0.25s ease !important;
            }
            .gh-rsh-mobile-best a[href*="/releases/download/"] {
                font-weight: 600 !important;
                color: var(--fgColor-done, #8250df) !important;
            }
            .gh-rsh-mobile-alt {
                position: relative !important;
                background-color: var(--bgColor-done-muted, rgba(130, 80, 223, 0.08)) !important;
                box-shadow: inset 3px 0 0 0 var(--borderColor-done-emphasis, rgba(130, 80, 223, 0.65)) !important;
            }
            .gh-rsh-badge {
                display: inline-flex;
                align-items: center;
                flex-shrink: 0;
                gap: 4px;
                margin-left: 8px;
                padding: 1px 8px;
                font-size: 12px;
                font-weight: 600;
                line-height: 18px;
                border-radius: 999px;
                vertical-align: middle;
                white-space: nowrap;
                user-select: none;
            }
            .gh-rsh-badge-short {
                display: none;
            }
            .gh-rsh-badge-best {
                background-color: var(--bgColor-success-emphasis, #1f883d);
                color: var(--fgColor-onEmphasis, #ffffff);
            }
            .gh-rsh-badge-alt {
                background-color: var(--bgColor-accent-muted, rgba(56, 139, 253, 0.15));
                color: var(--fgColor-accent, #0969da);
                border: 1px solid var(--borderColor-accent-muted, rgba(56, 139, 253, 0.4));
                font-weight: 500;
            }
            .gh-rsh-badge-mobile-best {
                background-color: var(--bgColor-done-emphasis, #8250df);
                color: var(--fgColor-onEmphasis, #ffffff);
            }
            .gh-rsh-badge-mobile-alt {
                background-color: var(--bgColor-done-muted, rgba(130, 80, 223, 0.14));
                color: var(--fgColor-done, #8250df);
                border: 1px solid var(--borderColor-done-muted, rgba(130, 80, 223, 0.4));
                font-weight: 500;
            }
            @media (max-width: 640px) {
                .gh-rsh-badge-full {
                    display: none;
                }
                .gh-rsh-badge-short {
                    display: inline;
                }
            }
            @keyframes gh-rsh-pulse {
                0%   { outline: 3px solid var(--fgColor-success, #2da44e); outline-offset: 2px; }
                100% { outline: 3px solid transparent; outline-offset: 8px; }
            }
            @keyframes gh-rsh-pulse-mobile {
                0%   { outline: 3px solid var(--fgColor-done, #8250df); outline-offset: 2px; }
                100% { outline: 3px solid transparent; outline-offset: 8px; }
            }
            .gh-rsh-flash {
                animation: gh-rsh-pulse 1.2s ease-out 2;
            }
            .gh-rsh-flash-mobile {
                animation: gh-rsh-pulse-mobile 1.2s ease-out 2;
            }
            @media (prefers-reduced-motion: reduce) {
                .gh-rsh-flash,
                .gh-rsh-flash-mobile {
                    animation: none !important;
                }
            }
            #${NAV_BAR_ID} {
                position: fixed;
                top: calc(16px + env(safe-area-inset-top, 0px));
                left: 50%;
                transform: translateX(-50%);
                z-index: 1000;
                display: flex;
                align-items: center;
                gap: 8px;
                max-width: calc(100vw - 24px);
                padding: 6px 12px;
                border-radius: 999px;
                background-color: var(--bgColor-default, #ffffff);
                color: var(--fgColor-default, #1f2328);
                border: 1px solid var(--borderColor-default, #d0d7de);
                box-shadow: var(--shadow-floating-medium, 0 8px 24px rgba(140, 149, 159, 0.28));
                font-size: 12px;
                line-height: 1.4;
                white-space: nowrap;
            }
            @media (prefers-color-scheme: dark) {
                .gh-rsh-mobile-best a[href*="/releases/download/"],
                .gh-rsh-badge-mobile-alt {
                    color: var(--fgColor-done, #a371f7) !important;
                }
                #${NAV_BAR_ID} {
                    background-color: var(--bgColor-default, #161b22);
                    color: var(--fgColor-default, #e6edf3);
                    border-color: var(--borderColor-default, #30363d);
                }
                #${NAV_BAR_ID} .gh-rsh-nav-switch[data-target="mobile"],
                #${NAV_BAR_ID}[data-tone="mobile"] .gh-rsh-nav-dl {
                    color: var(--fgColor-done, #a371f7) !important;
                }
            }
            #${NAV_BAR_ID}[hidden] {
                display: none !important;
            }
            #${NAV_BAR_ID} .gh-rsh-nav-switch {
                position: relative;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                flex-shrink: 0;
                width: 26px;
                height: 26px;
                margin-left: -4px;
                padding: 0;
                border-radius: 999px;
                cursor: pointer;
                color: var(--fgColor-success, #1a7f37);
                background-color: var(--bgColor-success-muted, rgba(46, 160, 67, 0.14));
                border: 1px solid var(--borderColor-success-muted, rgba(46, 160, 67, 0.42));
                transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease, transform 0.12s ease;
            }
            #${NAV_BAR_ID} .gh-rsh-nav-switch:hover {
                background-color: var(--bgColor-success-emphasis, #1f883d);
                color: var(--fgColor-onEmphasis, #ffffff);
                border-color: transparent;
            }
            #${NAV_BAR_ID} .gh-rsh-nav-switch:active {
                transform: scale(0.94);
            }
            #${NAV_BAR_ID} .gh-rsh-nav-switch[data-target="mobile"] {
                color: var(--fgColor-done, #8250df);
                background-color: var(--bgColor-done-muted, rgba(130, 80, 223, 0.14));
                border-color: var(--borderColor-done-muted, rgba(130, 80, 223, 0.45));
            }
            #${NAV_BAR_ID} .gh-rsh-nav-switch[data-target="mobile"]:hover {
                background-color: var(--bgColor-done-emphasis, #8250df);
                color: var(--fgColor-onEmphasis, #ffffff);
                border-color: transparent;
            }
            #${NAV_BAR_ID} .gh-rsh-nav-switch[data-other-has-match="1"]::after {
                content: '';
                position: absolute;
                top: -2px;
                right: -2px;
                width: 7px;
                height: 7px;
                border-radius: 999px;
                background-color: var(--bgColor-done-emphasis, #8250df);
                box-shadow: 0 0 0 1.5px var(--bgColor-default, #ffffff);
            }
            #${NAV_BAR_ID} .gh-rsh-nav-switch[data-target="mobile"][data-other-has-match="1"]::after {
                background-color: var(--bgColor-success-emphasis, #1f883d);
            }
            #${NAV_BAR_ID} .gh-rsh-nav-switch[hidden] {
                display: none !important;
            }
            #${NAV_BAR_ID} .gh-rsh-nav-label {
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                color: var(--fgColor-default, #1f2328);
                font-weight: 500;
            }
            #${NAV_BAR_ID} .gh-rsh-nav-btn {
                cursor: pointer;
                flex-shrink: 0;
                border: none;
                border-radius: 999px;
                padding: 4px 12px;
                max-width: 240px;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                font-size: 12px;
                font-weight: 600;
                background-color: var(--bgColor-success-emphasis, #1f883d);
                color: var(--fgColor-onEmphasis, #ffffff);
                transition: opacity 0.15s ease, background-color 0.15s ease;
            }
            #${NAV_BAR_ID} .gh-rsh-nav-btn:hover {
                opacity: 0.9;
            }
            #${NAV_BAR_ID}[data-tone="mobile"] .gh-rsh-nav-btn {
                background-color: var(--bgColor-done-emphasis, #8250df);
            }
            #${NAV_BAR_ID} .gh-rsh-nav-retry {
                cursor: pointer;
                flex-shrink: 0;
                border-radius: 999px;
                padding: 3px 10px;
                font-size: 12px;
                font-weight: 600;
                color: var(--fgColor-attention, #9a6700);
                background-color: var(--bgColor-attention-muted, rgba(212, 167, 44, 0.15));
                border: 1px solid var(--borderColor-attention-muted, rgba(212, 167, 44, 0.4));
            }
            #${NAV_BAR_ID} .gh-rsh-nav-dl {
                display: inline-flex;
                align-items: center;
                flex-shrink: 0;
                text-decoration: none !important;
                border-radius: 999px;
                padding: 3px 10px;
                font-size: 12px;
                font-weight: 600;
                color: var(--fgColor-success, #1a7f37) !important;
                background-color: var(--bgColor-success-muted, rgba(46, 160, 67, 0.12));
                border: 1px solid var(--borderColor-success-muted, rgba(46, 160, 67, 0.4));
                transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
            }
            #${NAV_BAR_ID} .gh-rsh-nav-dl:hover {
                background-color: var(--bgColor-success-emphasis, #1f883d);
                color: var(--fgColor-onEmphasis, #ffffff) !important;
            }
            #${NAV_BAR_ID}[data-tone="mobile"] .gh-rsh-nav-dl {
                color: var(--fgColor-done, #8250df) !important;
                background-color: var(--bgColor-done-muted, rgba(130, 80, 223, 0.14));
                border-color: var(--borderColor-done-muted, rgba(130, 80, 223, 0.42));
            }
            #${NAV_BAR_ID}[data-tone="mobile"] .gh-rsh-nav-dl:hover {
                background-color: var(--bgColor-done-emphasis, #8250df);
                color: var(--fgColor-onEmphasis, #ffffff) !important;
            }
            #${NAV_BAR_ID} .gh-rsh-nav-btn[hidden],
            #${NAV_BAR_ID} .gh-rsh-nav-dl[hidden],
            #${NAV_BAR_ID} .gh-rsh-nav-retry[hidden] {
                display: none !important;
            }
            #${NAV_BAR_ID} .gh-rsh-nav-close {
                cursor: pointer;
                flex-shrink: 0;
                border: none;
                background: transparent;
                color: var(--fgColor-muted, #656d76);
                font-size: 15px;
                line-height: 1;
                padding: 2px 4px;
            }
            #${NAV_BAR_ID} .gh-rsh-nav-close:hover {
                color: var(--fgColor-default, #1f2328);
            }
        `;
        document.head.appendChild(style);
    }

    function injectModalStyles() {
        if (document.getElementById(MODAL_STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = MODAL_STYLE_ID;
        style.textContent = `
            #${SETTINGS_MODAL_ID} {
                position: fixed;
                inset: 0;
                z-index: 10000;
                display: flex;
                align-items: center;
                justify-content: center;
                padding: 16px;
                background-color: rgba(1, 4, 9, 0.55);
                backdrop-filter: blur(2px);
            }
            #${SETTINGS_MODAL_ID}[hidden] {
                display: none !important;
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-modal-card {
                width: 100%;
                max-width: 480px;
                max-height: calc(100vh - 32px);
                display: flex;
                flex-direction: column;
                border-radius: 12px;
                background-color: var(--bgColor-default, #ffffff);
                color: var(--fgColor-default, #1f2328);
                border: 1px solid var(--borderColor-default, #d0d7de);
                box-shadow: var(--shadow-floating-large, 0 16px 48px rgba(1, 4, 9, 0.32));
                overflow: hidden;
                font-size: 13px;
                line-height: 1.5;
            }
            @media (prefers-color-scheme: dark) {
                #${SETTINGS_MODAL_ID} .gh-rsh-modal-card {
                    background-color: var(--bgColor-default, #161b22);
                    color: var(--fgColor-default, #e6edf3);
                    border-color: var(--borderColor-default, #30363d);
                }
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-modal-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                flex-shrink: 0;
                padding: 14px 16px;
                border-bottom: 1px solid var(--borderColor-muted, #d8dee4);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-modal-title {
                margin: 0;
                font-size: 14px;
                font-weight: 600;
                color: var(--fgColor-default, #1f2328);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-modal-close {
                cursor: pointer;
                border: none;
                background: transparent;
                color: var(--fgColor-muted, #656d76);
                font-size: 18px;
                line-height: 1;
                padding: 2px 6px;
                border-radius: 6px;
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-modal-close:hover {
                background-color: var(--bgColor-muted, #f6f8fa);
                color: var(--fgColor-default, #1f2328);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-modal-body {
                padding: 16px;
                display: flex;
                flex-direction: column;
                gap: 12px;
                overflow-y: auto;
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-detected-box {
                padding: 8px 12px;
                border-radius: 8px;
                background-color: var(--bgColor-muted, #f6f8fa);
                border: 1px solid var(--borderColor-muted, #d8dee4);
                font-size: 12px;
                color: var(--fgColor-muted, #656d76);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-detected-box strong {
                color: var(--fgColor-default, #1f2328);
                font-weight: 600;
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-section {
                display: flex;
                flex-direction: column;
                gap: 10px;
                padding: 12px;
                border-radius: 8px;
                border: 1px solid var(--borderColor-muted, #d8dee4);
                background-color: var(--bgColor-muted, #f6f8fa);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-section-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-section-title {
                display: inline-flex;
                align-items: center;
                gap: 6px;
                font-size: 12px;
                font-weight: 600;
                color: var(--fgColor-default, #1f2328);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-section-tag {
                font-size: 11px;
                font-weight: 600;
                padding: 1px 7px;
                border-radius: 999px;
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-section-tag-desktop {
                color: var(--fgColor-success, #1a7f37);
                background-color: var(--bgColor-success-muted, rgba(46, 160, 67, 0.14));
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-section-tag-mobile {
                color: var(--fgColor-done, #8250df);
                background-color: var(--bgColor-done-muted, rgba(130, 80, 223, 0.14));
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-field-grid {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: 10px;
            }
            @media (max-width: 480px) {
                #${SETTINGS_MODAL_ID} .gh-rsh-field-grid {
                    grid-template-columns: 1fr;
                }
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-field {
                display: flex;
                flex-direction: column;
                gap: 5px;
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-field label {
                font-size: 12px;
                font-weight: 600;
                color: var(--fgColor-default, #1f2328);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-field select {
                width: 100%;
                padding: 6px 10px;
                border-radius: 6px;
                border: 1px solid var(--borderColor-default, #d0d7de);
                background-color: var(--bgColor-default, #ffffff);
                color: var(--fgColor-default, #1f2328);
                font-size: 13px;
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-field select:disabled {
                opacity: 0.55;
                cursor: not-allowed;
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-hint {
                margin: 0;
                font-size: 12px;
                line-height: 1.45;
                color: var(--fgColor-muted, #656d76);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-checkbox-group {
                display: flex;
                flex-direction: column;
                gap: 8px;
                padding-top: 8px;
                border-top: 1px solid var(--borderColor-muted, #d8dee4);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-checkbox {
                display: flex;
                align-items: center;
                gap: 8px;
                cursor: pointer;
                font-size: 13px;
                color: var(--fgColor-default, #1f2328);
                user-select: none;
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-modal-footer {
                display: flex;
                align-items: center;
                justify-content: space-between;
                flex-shrink: 0;
                padding: 12px 16px;
                background-color: var(--bgColor-muted, #f6f8fa);
                border-top: 1px solid var(--borderColor-muted, #d8dee4);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-modal-actions {
                display: flex;
                align-items: center;
                gap: 8px;
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-btn {
                cursor: pointer;
                padding: 5px 12px;
                border-radius: 6px;
                font-size: 12px;
                font-weight: 600;
                border: 1px solid var(--borderColor-default, #d0d7de);
                background-color: var(--bgColor-default, #ffffff);
                color: var(--fgColor-default, #1f2328);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-btn:hover {
                background-color: var(--bgColor-neutral-muted, rgba(175, 184, 193, 0.2));
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-btn-primary {
                border-color: transparent;
                background-color: var(--bgColor-success-emphasis, #1f883d);
                color: var(--fgColor-onEmphasis, #ffffff);
            }
            #${SETTINGS_MODAL_ID} .gh-rsh-btn-primary:hover {
                opacity: 0.9;
                background-color: var(--bgColor-success-emphasis, #1f883d);
            }
        `;
        document.head.appendChild(style);
    }

    function updateModalDetectedLabel() {
        const modal = document.getElementById(SETTINGS_MODAL_ID);
        if (!modal || modal.hidden) return;
        const detected = cachedProfile;
        const detectedEl = modal.querySelector('.gh-rsh-detected-val');
        if (detectedEl && detected) {
            const devKind = isDesktopOs(detected.os) ? '桌面设备' : isMobileOs(detected.os) ? '移动设备' : '未知设备';
            detectedEl.textContent = `${formatProfileLabel(detected)}（${devKind}）`;
        }
        const desktopAutoOpt = modal.querySelector('#gh-rsh-opt-desktop-os option[value="auto"]');
        const mobileAutoOpt = modal.querySelector('#gh-rsh-opt-mobile-os option[value="auto"]');
        if (desktopAutoOpt && detected) {
            desktopAutoOpt.textContent = isDesktopOs(detected.os)
                ? `自动探测（当前：${formatProfileLabel({ os: detected.os, arch: '' })}）`
                : '自动探测（仅桌面设备生效）';
        }
        if (mobileAutoOpt && detected) {
            mobileAutoOpt.textContent = isMobileOs(detected.os)
                ? `自动探测（当前：${formatProfileLabel({ os: detected.os, arch: '' })}）`
                : '自动探测（仅移动设备生效）';
        }
    }

    function updateModalDisabledStates(modal) {
        const desktopOff = modal.querySelector('#gh-rsh-opt-desktop-os')?.value === 'off';
        const mobileOff = modal.querySelector('#gh-rsh-opt-mobile-os')?.value === 'off';
        const desktopArchEl = modal.querySelector('#gh-rsh-opt-desktop-arch');
        const desktopFormatEl = modal.querySelector('#gh-rsh-opt-desktop-format');
        const mobileArchEl = modal.querySelector('#gh-rsh-opt-mobile-arch');

        if (desktopArchEl) desktopArchEl.disabled = desktopOff;
        if (desktopFormatEl) desktopFormatEl.disabled = desktopOff;
        if (mobileArchEl) mobileArchEl.disabled = mobileOff;
    }

    function closeSettingsModal() {
        const modal = document.getElementById(SETTINGS_MODAL_ID);
        if (modal) modal.hidden = true;
    }

    function syncSettingsModalForm(modal, settings) {
        const desktopOsSelect = modal.querySelector('#gh-rsh-opt-desktop-os');
        const desktopArchSelect = modal.querySelector('#gh-rsh-opt-desktop-arch');
        const desktopFormatSelect = modal.querySelector('#gh-rsh-opt-desktop-format');
        const mobileOsSelect = modal.querySelector('#gh-rsh-opt-mobile-os');
        const mobileArchSelect = modal.querySelector('#gh-rsh-opt-mobile-arch');
        const releasePrefSelect = modal.querySelector('#gh-rsh-opt-release-pref');
        const scrollCheck = modal.querySelector('#gh-rsh-opt-autoscroll');
        const navCheck = modal.querySelector('#gh-rsh-opt-navbar');

        if (desktopOsSelect) desktopOsSelect.value = settings.desktopOs;
        if (desktopArchSelect) desktopArchSelect.value = settings.desktopArch;
        if (desktopFormatSelect) desktopFormatSelect.value = settings.desktopFormat;
        if (mobileOsSelect) mobileOsSelect.value = settings.mobileOs;
        if (mobileArchSelect) mobileArchSelect.value = settings.mobileArch;
        if (releasePrefSelect) releasePrefSelect.value = settings.releasePreference;
        if (scrollCheck) scrollCheck.checked = settings.autoScroll;
        if (navCheck) navCheck.checked = settings.showNavBar;
        updateModalDisabledStates(modal);
    }

    function applyUpdatedSettings(nextSettings) {
        saveSettings(nextSettings);
        closeSettingsModal();
        didAutoScrollPageKey = null;
        forceScrollNextScanPageKey = userSettings.autoScroll ? getPageKey() : null;
        userInteractedPageKey = null;
        userSwitchedTargetPageKey = null;
        currentActiveTarget = 'desktop';

        const bar = document.getElementById(NAV_BAR_ID);
        if (bar) {
            delete bar.dataset.dismissedKey;
            if (!userSettings.showNavBar) bar.hidden = true;
        }

        if (isReleasePage()) {
            scanAndHighlight();
        }
    }

    let escListenerBound = false;

    function ensureSettingsModal() {
        let modal = document.getElementById(SETTINGS_MODAL_ID);
        if (modal) return modal;

        injectModalStyles();
        modal = document.createElement('div');
        modal.id = SETTINGS_MODAL_ID;
        modal.hidden = true;
        modal.innerHTML = `
            <div class="gh-rsh-modal-card" role="dialog" aria-modal="true" aria-labelledby="gh-rsh-modal-title">
                <div class="gh-rsh-modal-header">
                    <h3 id="gh-rsh-modal-title" class="gh-rsh-modal-title">GitHub Release 智能高亮设置</h3>
                    <button type="button" class="gh-rsh-modal-close" aria-label="关闭设置" title="关闭">×</button>
                </div>
                <div class="gh-rsh-modal-body">
                    <div class="gh-rsh-detected-box">
                        当前自动探测环境：<strong class="gh-rsh-detected-val"></strong>
                    </div>
                    <div class="gh-rsh-section">
                        <div class="gh-rsh-section-header">
                            <span class="gh-rsh-section-title">${ICON_DESKTOP_SVG}<span>桌面端配置</span></span>
                            <span class="gh-rsh-section-tag gh-rsh-section-tag-desktop">优先显示 · 绿色高亮</span>
                        </div>
                        <div class="gh-rsh-field-grid">
                            <div class="gh-rsh-field">
                                <label for="gh-rsh-opt-desktop-os">桌面操作系统</label>
                                <select id="gh-rsh-opt-desktop-os">
                                    <option value="auto">自动探测（仅桌面设备生效）</option>
                                    <option value="windows">Windows</option>
                                    <option value="darwin">macOS</option>
                                    <option value="linux">Linux</option>
                                    <option value="off">停用桌面端</option>
                                </select>
                            </div>
                            <div class="gh-rsh-field">
                                <label for="gh-rsh-opt-desktop-arch">桌面 CPU 架构</label>
                                <select id="gh-rsh-opt-desktop-arch">
                                    <option value="auto">自动探测（默认）</option>
                                    <option value="amd64">x64 (amd64 / x86_64)</option>
                                    <option value="arm64">ARM64 (aarch64)</option>
                                    <option value="x86">x86 (32-bit)</option>
                                    <option value="arm">ARM32 (armv7 / armhf)</option>
                                    <option value="loong64">LoongArch64</option>
                                    <option value="riscv64">RISC-V 64</option>
                                </select>
                            </div>
                        </div>
                        <div class="gh-rsh-field">
                            <label for="gh-rsh-opt-desktop-format">桌面安装包格式偏好</label>
                            <select id="gh-rsh-opt-desktop-format">
                                <option value="auto">智能默认（按系统常用安装格式）</option>
                                <option value="installer">优先标准安装包（.exe / .msi / .dmg / .pkg）</option>
                                <option value="portable">优先便携压缩包（.zip / .7z / .tar.gz）</option>
                                <option value="appimage">Linux：优先 .AppImage</option>
                                <option value="deb">Linux：优先 .deb（Debian / Ubuntu）</option>
                                <option value="rpm">Linux：优先 .rpm（Fedora / RHEL / openSUSE）</option>
                                <option value="pkg_tar">Linux：优先 .pkg.tar.*（Arch Linux）</option>
                                <option value="flatpak">Linux：优先 .flatpak / .snap</option>
                                <option value="bare">Linux / macOS：优先无扩展名原生二进制</option>
                            </select>
                        </div>
                    </div>
                    <div class="gh-rsh-section">
                        <div class="gh-rsh-section-header">
                            <span class="gh-rsh-section-title">${ICON_MOBILE_SVG}<span>移动端配置</span></span>
                            <span class="gh-rsh-section-tag gh-rsh-section-tag-mobile">双端时紫色高亮</span>
                        </div>
                        <div class="gh-rsh-field-grid">
                            <div class="gh-rsh-field">
                                <label for="gh-rsh-opt-mobile-os">移动操作系统</label>
                                <select id="gh-rsh-opt-mobile-os">
                                    <option value="auto">自动探测（仅移动设备生效）</option>
                                    <option value="android">Android</option>
                                    <option value="ios">iOS</option>
                                    <option value="off">停用移动端</option>
                                </select>
                            </div>
                            <div class="gh-rsh-field">
                                <label for="gh-rsh-opt-mobile-arch">移动 CPU 架构</label>
                                <select id="gh-rsh-opt-mobile-arch">
                                    <option value="auto">智能默认（默认 ARM64）</option>
                                    <option value="arm64">ARM64 (arm64-v8a)</option>
                                    <option value="arm">ARM32 (armeabi-v7a)</option>
                                    <option value="amd64">x86_64</option>
                                    <option value="x86">x86 (32-bit)</option>
                                </select>
                            </div>
                        </div>
                    </div>
                    <div class="gh-rsh-field">
                        <label for="gh-rsh-opt-release-pref">优先定位版本类型</label>
                        <select id="gh-rsh-opt-release-pref">
                            <option value="all">包含预览版（默认：beta / alpha / rc / pre / nightly 也算）</option>
                            <option value="stable">仅定位正式版（跳过预览版，优先定位 Latest 正式版）</option>
                        </select>
                    </div>
                    <p class="gh-rsh-hint">同时启用桌面端与移动端时，悬浮栏默认优先定位桌面端，点击悬浮栏左侧图标可一键在桌面端与移动端之间切换。</p>
                    <div class="gh-rsh-checkbox-group">
                        <label class="gh-rsh-checkbox">
                            <input type="checkbox" id="gh-rsh-opt-autoscroll">
                            <span>进入 Release 页面自动滚动定位到推荐安装包</span>
                        </label>
                        <label class="gh-rsh-checkbox">
                            <input type="checkbox" id="gh-rsh-opt-navbar">
                            <span>显示顶部快捷定位与直达下载悬浮栏</span>
                        </label>
                    </div>
                </div>
                <div class="gh-rsh-modal-footer">
                    <button type="button" class="gh-rsh-btn" data-action="reset">恢复默认</button>
                    <div class="gh-rsh-modal-actions">
                        <button type="button" class="gh-rsh-btn" data-action="cancel">取消</button>
                        <button type="button" class="gh-rsh-btn gh-rsh-btn-primary" data-action="save">保存并生效</button>
                    </div>
                </div>
            </div>
        `;

        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeSettingsModal();
        });
        modal.querySelector('.gh-rsh-modal-close').addEventListener('click', closeSettingsModal);
        modal.querySelector('[data-action="cancel"]').addEventListener('click', closeSettingsModal);
        modal.querySelector('#gh-rsh-opt-desktop-os').addEventListener('change', () => updateModalDisabledStates(modal));
        modal.querySelector('#gh-rsh-opt-mobile-os').addEventListener('change', () => updateModalDisabledStates(modal));
        modal.querySelector('[data-action="reset"]').addEventListener('click', () => {
            syncSettingsModalForm(modal, DEFAULT_SETTINGS);
        });
        modal.querySelector('[data-action="save"]').addEventListener('click', () => {
            applyUpdatedSettings({
                desktopOs: modal.querySelector('#gh-rsh-opt-desktop-os').value,
                desktopArch: modal.querySelector('#gh-rsh-opt-desktop-arch').value,
                desktopFormat: modal.querySelector('#gh-rsh-opt-desktop-format').value,
                mobileOs: modal.querySelector('#gh-rsh-opt-mobile-os').value,
                mobileArch: modal.querySelector('#gh-rsh-opt-mobile-arch').value,
                releasePreference: modal.querySelector('#gh-rsh-opt-release-pref').value,
                autoScroll: modal.querySelector('#gh-rsh-opt-autoscroll').checked,
                showNavBar: modal.querySelector('#gh-rsh-opt-navbar').checked
            });
        });

        if (!escListenerBound) {
            escListenerBound = true;
            document.addEventListener('keydown', (e) => {
                const cur = document.getElementById(SETTINGS_MODAL_ID);
                if (e.key === 'Escape' && cur && !cur.hidden) {
                    closeSettingsModal();
                }
            });
        }

        document.body.appendChild(modal);
        return modal;
    }

    function openSettingsModal() {
        ensureProfileInit();
        const modal = ensureSettingsModal();
        userSettings = loadSettings();
        syncSettingsModalForm(modal, userSettings);
        modal.hidden = false;
        updateModalDetectedLabel();
    }

    if (typeof GM_registerMenuCommand === 'function') {
        try {
            GM_registerMenuCommand('匹配偏好设置（系统 / 架构 / 格式）', openSettingsModal);
        } catch (e) {}
    }

    // ═══════════════════════════════════════════════════════════
    // §4  安全校验、DOM 净化与响应式保护工具
    // ═══════════════════════════════════════════════════════════

    const RESPONSIVE_DISPLAY_RE = /\bd-(?:sm|md|lg|xl|xxl)-(?:block|inline|inline-block|flex|inline-flex|grid|table|none)\b/;

    function hasResponsiveDisplayClass(el) {
        return Boolean(el && el.className && typeof el.className === 'string' && RESPONSIVE_DISPLAY_RE.test(el.className));
    }

    function isActuallyHidden(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.hidden || el.hasAttribute('hidden')) return true;
        if (el.style && el.style.display === 'none') return true;
        try {
            return window.getComputedStyle(el).display === 'none';
        } catch (e) {
            return el.classList && el.classList.contains('d-none');
        }
    }

    function isHiddenWithin(el, stopAt) {
        let cur = el;
        while (cur && cur !== stopAt && cur !== document.body) {
            if (isActuallyHidden(cur)) {
                return true;
            }
            cur = cur.parentElement;
        }
        return false;
    }

    // 仅解除附件容器内确认属于截断机制的隐藏状态，不触碰响应式显示类与容器外部布局
    function unhideWithinContainer(el, container) {
        let cur = el;
        let changed = false;
        while (cur && cur !== document.body) {
            if (cur.tagName === 'DETAILS') {
                if (!cur.open && !userCollapsedDetails.has(cur)) {
                    cur.open = true;
                    changed = true;
                }
                if (cur === container) break;
            }
            if (cur !== container && !hasResponsiveDisplayClass(cur)) {
                if (cur.hidden || cur.hasAttribute?.('hidden')) {
                    cur.hidden = false;
                    cur.removeAttribute('hidden');
                    changed = true;
                }
                if (cur.style && cur.style.display === 'none') {
                    cur.style.display = '';
                    changed = true;
                }
                if (cur.classList && cur.classList.contains('d-none') && isActuallyHidden(cur)) {
                    cur.classList.remove('d-none');
                    changed = true;
                }
            }
            if (cur === container) break;
            cur = cur.parentElement;
        }
        return changed;
    }

    function isSafeExpandedAssetsUrl(rawUrl) {
        if (!rawUrl) return null;
        try {
            const parsed = new URL(rawUrl, location.origin);
            if (parsed.origin !== location.origin) return null;
            const { owner, repo } = getRepoContext();
            if (!owner || !repo) return null;
            const expectedPrefix = `/${owner}/${repo}/releases/expanded_assets/`.toLowerCase();
            if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) return null;
            return parsed;
        } catch (e) {
            return null;
        }
    }

    function isValidReleaseDownloadUrl(rawHref) {
        if (!rawHref) return null;
        try {
            const parsed = new URL(rawHref, location.origin);
            if (parsed.protocol !== 'https:' && parsed.protocol !== location.protocol) return null;
            if (parsed.origin !== location.origin) return null;
            const { owner, repo } = getRepoContext();
            if (!owner || !repo) return null;
            const expectedPrefix = `/${owner}/${repo}/releases/download/`.toLowerCase();
            if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) return null;
            const rest = parsed.pathname.slice(expectedPrefix.length);
            if (!rest.includes('/')) return null;
            return parsed;
        } catch (e) {
            return null;
        }
    }

    // 对手动 fetch 得到的 HTML 片段执行严格净化：去除一切主动元素、事件属性及危险协议
    const FORBIDDEN_TAGS_SELECTOR =
        'script, iframe, object, embed, form, style, link, meta, base, template, noscript, audio, video, foreignObject';

    function sanitizeFetchedAssetsDom(html) {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        doc.body.querySelectorAll(FORBIDDEN_TAGS_SELECTOR).forEach((el) => el.remove());

        const hasValidAssetMarkup = Boolean(
            doc.body.querySelector('a[href*="/releases/download/"], a[href*="/archive/refs/"], a[href*="/attestations/"]')
        );
        if (!hasValidAssetMarkup) {
            return null;
        }

        doc.body.querySelectorAll('*').forEach((el) => {
            for (const attr of Array.from(el.attributes)) {
                const name = attr.name.toLowerCase();
                const val = attr.value.trim();
                if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
                    el.removeAttribute(attr.name);
                    continue;
                }
                if (name === 'href' || name === 'src' || name === 'xlink:href') {
                    if (/^(?:javascript|vbscript|data):/i.test(val)) {
                        el.removeAttribute(attr.name);
                    }
                }
            }
        });

        return doc.body;
    }

    function scrollToRow(row, container, { isMobileTone = false } = {}) {
        if (!row) return;
        const targetContainer = container || row.closest('details') || row.closest('section') || row.parentElement;
        if (targetContainer && targetContainer.tagName === 'DETAILS' && !targetContainer.open) {
            targetContainer.open = true;
        }
        unhideWithinContainer(row, targetContainer);
        const reduced = prefersReducedMotion();
        row.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
        if (!reduced) {
            const flashClass = isMobileTone ? 'gh-rsh-flash-mobile' : 'gh-rsh-flash';
            row.classList.remove('gh-rsh-flash', 'gh-rsh-flash-mobile');
            void row.offsetWidth;
            row.classList.add(flashClass);
        }
    }

    function toggleActiveTarget() {
        if (!currentScanContext?.profiles?.isDual) return;
        currentActiveTarget = currentActiveTarget === 'desktop' ? 'mobile' : 'desktop';
        userSwitchedTargetPageKey = getPageKey();
        renderNavBarForCurrentSelection({ scrollOnSwitch: true });
    }

    function ensureNavBar() {
        let bar = document.getElementById(NAV_BAR_ID);
        if (!bar) {
            bar = document.createElement('div');
            bar.id = NAV_BAR_ID;
            bar.hidden = true;
            bar.innerHTML = `
                <button type="button" class="gh-rsh-nav-switch" data-target="desktop" hidden></button>
                <span class="gh-rsh-nav-label" role="status" aria-live="polite"></span>
                <button type="button" class="gh-rsh-nav-btn" hidden></button>
                <a class="gh-rsh-nav-dl" rel="noopener" data-turbo="false" hidden>↓ 下载</a>
                <button type="button" class="gh-rsh-nav-retry" hidden>重试</button>
                <button type="button" class="gh-rsh-nav-close" aria-label="关闭提示" title="关闭提示">×</button>
            `;
            document.body.appendChild(bar);
        }

        if (!boundNavBars.has(bar)) {
            boundNavBars.add(bar);
            bar.querySelector('.gh-rsh-nav-switch')?.addEventListener('click', toggleActiveTarget);
            bar.querySelector('.gh-rsh-nav-btn')?.addEventListener('click', () => {
                if (currentBestRow && document.contains(currentBestRow)) {
                    const isMobileTone = Boolean(currentScanContext?.profiles?.isDual && currentActiveTarget === 'mobile');
                    scrollToRow(currentBestRow, currentPrimaryContainer, { isMobileTone });
                } else {
                    didAutoScrollPageKey = null;
                    userInteractedPageKey = null;
                    scanAndHighlight();
                }
            });
            bar.querySelector('.gh-rsh-nav-retry')?.addEventListener('click', () => {
                if (currentPrimaryContainer) {
                    resetContainerLoadState(currentPrimaryContainer);
                    containerCacheMap.delete(currentPrimaryContainer);
                }
                scanAndHighlight();
            });
            bar.querySelector('.gh-rsh-nav-close')?.addEventListener('click', () => {
                bar.dataset.dismissedKey = getPageKey();
                bar.hidden = true;
            });
        }
        return bar;
    }

    function updateNavBarState({
        statusText,
        buttonText = '',
        buttonTitle = '',
        downloadHref = '',
        showRetry = false,
        tone = 'desktop',
        showSwitch = false,
        activeTarget = 'desktop',
        switchTitle = '',
        otherHasMatch = false
    }) {
        const pageKey = getPageKey();
        if (!userSettings.showNavBar) {
            const existing = document.getElementById(NAV_BAR_ID);
            if (existing) existing.hidden = true;
            return;
        }

        const bar = ensureNavBar();
        const switchEl = bar.querySelector('.gh-rsh-nav-switch');
        const labelEl = bar.querySelector('.gh-rsh-nav-label');
        const btnEl = bar.querySelector('.gh-rsh-nav-btn');
        const dlEl = bar.querySelector('.gh-rsh-nav-dl');
        const retryEl = bar.querySelector('.gh-rsh-nav-retry');

        bar.dataset.tone = tone === 'mobile' ? 'mobile' : 'desktop';

        if (switchEl) {
            if (showSwitch) {
                const targetVal = activeTarget === 'mobile' ? 'mobile' : 'desktop';
                if (switchEl.dataset.target !== targetVal || !switchEl.firstElementChild) {
                    switchEl.dataset.target = targetVal;
                    switchEl.innerHTML = targetVal === 'mobile' ? ICON_MOBILE_SVG : ICON_DESKTOP_SVG;
                }
                switchEl.dataset.otherHasMatch = otherHasMatch ? '1' : '0';
                const tooltip =
                    switchTitle ||
                    (targetVal === 'mobile' ? '当前移动端，点击切换桌面端' : '当前桌面端，点击切换移动端');
                switchEl.title = tooltip;
                switchEl.setAttribute('aria-label', tooltip);
                switchEl.hidden = false;
            } else {
                switchEl.hidden = true;
            }
        }

        if (labelEl) labelEl.textContent = statusText;
        if (btnEl) {
            if (buttonText) {
                btnEl.textContent = buttonText;
                btnEl.title = buttonTitle || buttonText;
                btnEl.hidden = false;
            } else {
                btnEl.hidden = true;
            }
        }
        if (dlEl) {
            const validated = downloadHref ? isValidReleaseDownloadUrl(downloadHref) : null;
            if (validated) {
                dlEl.href = validated.href;
                dlEl.title = buttonTitle ? `直接下载 ${buttonTitle}` : '直接下载';
                dlEl.hidden = false;
            } else {
                dlEl.removeAttribute('href');
                dlEl.hidden = true;
            }
        }
        if (retryEl) {
            retryEl.hidden = !showRetry;
        }

        bar.hidden = bar.dataset.dismissedKey === pageKey;
    }

    // ═══════════════════════════════════════════════════════════
    // §5  容器定位与统一异步加载状态机（去重 + AbortController）
    // ═══════════════════════════════════════════════════════════

    const ASSETS_SUMMARY_RE = /^(?:Assets\b|(?:资产|附件|资源|檔案)(?:\s|\d|$))/i;
    const FRAGMENT_SELECTOR =
        'include-fragment[src*="/releases/expanded_assets/"], include-fragment[data-deferred-src*="/releases/expanded_assets/"], include-fragment[data-src*="/releases/expanded_assets/"]';

    function getReleaseRoot() {
        return (
            document.querySelector('#repo-content-turbo-frame') ||
            document.querySelector('main') ||
            document.querySelector('.repository-content') ||
            document.body
        );
    }

    function getReleaseAssetContainers() {
        const root = getReleaseRoot();

        const detailsList = Array.from(root.querySelectorAll('details')).filter((details) => {
            if (details.closest('.markdown-body')) return false;
            if (details.classList.contains('details-overlay')) return false;
            const summary = details.querySelector(':scope > summary');
            if (summary && ASSETS_SUMMARY_RE.test((summary.textContent || '').trim())) return true;
            if (details.querySelector(FRAGMENT_SELECTOR)) return true;
            if (details.querySelector('a[href*="/releases/download/"], a[href*="/archive/refs/"]')) return true;
            return false;
        });

        if (detailsList.length > 0) {
            return detailsList.filter((d) => !detailsList.some((parent) => parent !== d && parent.contains(d)));
        }

        const fallbackSet = new Set();
        root.querySelectorAll(`${FRAGMENT_SELECTOR}, a[href*="/releases/download/"]`).forEach((el) => {
            if (el.closest('.markdown-body')) return;
            const box = el.closest('section') || el.closest('.Box') || root;
            fallbackSet.add(box);
        });
        return Array.from(fallbackSet);
    }

    const PRERELEASE_BADGE_RE = /^(?:Pre-?release|预发布|预览版)$/i;
    const PRERELEASE_KEYWORD_RE =
        /(?:^|[-_.\s/()[\]]|\d)(?:alpha|beta|rc|pre(?:[-_.]?release)?|nightly|canary|preview|dev|snapshot|insiders?)(?:[-_.\s/()[\]]|\d|$)/i;

    function getReleaseCard(container) {
        if (!container) return null;
        return (
            container.closest('section') ||
            container.closest('[data-test-selector="release-card"]') ||
            container.closest('article') ||
            container.parentElement
        );
    }

    function hasLatestBadge(releaseCard) {
        if (!releaseCard) return false;
        const latestLinks = releaseCard.querySelectorAll('a[href$="/releases/latest"]');
        for (const link of latestLinks) {
            if (!link.closest('.markdown-body')) return true;
        }
        const successLabels = releaseCard.querySelectorAll('span.Label--success, span[class*="Label--success"]');
        for (const label of successLabels) {
            if (label.closest('.markdown-body')) continue;
            const text = (label.textContent || '').trim();
            if (/^(?:Latest|最新|最新版)$/i.test(text)) return true;
        }
        return false;
    }

    function hasPrereleaseBadge(releaseCard) {
        if (!releaseCard) return false;
        const labels = releaseCard.querySelectorAll(
            'span.Label--warning, span[class*="Label--warning"], span.Label--attention, span[class*="Label--attention"], span.Label'
        );
        for (const label of labels) {
            if (label.closest('.markdown-body')) continue;
            const text = (label.textContent || '').trim();
            if (PRERELEASE_BADGE_RE.test(text)) return true;
        }
        return false;
    }

    function extractReleaseDescriptorTexts(container, releaseCard) {
        const texts = [];
        const addText = (val) => {
            const clean = String(val || '').trim();
            if (clean) texts.push(clean);
        };

        const frag = container?.querySelector(FRAGMENT_SELECTOR);
        if (frag) {
            const src =
                frag.getAttribute('src') || frag.getAttribute('data-deferred-src') || frag.getAttribute('data-src') || '';
            const m = src.match(/\/releases\/expanded_assets\/([^?#]+)/);
            if (m) {
                try {
                    addText(decodeURIComponent(m[1]));
                } catch (e) {
                    addText(m[1]);
                }
            }
        }

        if (releaseCard) {
            const tagLinks = releaseCard.querySelectorAll('a[href*="/releases/tag/"]');
            for (const link of tagLinks) {
                if (link.closest('.markdown-body')) continue;
                const href = (link.getAttribute('href') || '').split('?')[0].split('#')[0];
                const m = href.match(/\/releases\/tag\/(.+)$/);
                if (m) {
                    const seg = m[1].replace(/\/+$/, '');
                    try {
                        addText(decodeURIComponent(seg));
                    } catch (e) {
                        addText(seg);
                    }
                }
                addText(link.textContent);
            }
            const headings = releaseCard.querySelectorAll('h1, h2, [data-test-selector="release-title"]');
            for (const heading of headings) {
                if (!heading.closest('.markdown-body')) {
                    addText(heading.textContent);
                }
            }
        }

        const dlLink = container?.querySelector('a[href*="/releases/download/"]');
        if (dlLink && !dlLink.closest('.markdown-body')) {
            const href = (dlLink.getAttribute('href') || '').split('?')[0].split('#')[0];
            const m = href.match(/\/releases\/download\/(.+)\/[^/]+$/);
            if (m) {
                try {
                    addText(decodeURIComponent(m[1]));
                } catch (e) {
                    addText(m[1]);
                }
            }
        }

        return texts;
    }

    function stripRepoNameFromText(text, repoName) {
        if (!text || !repoName) return text || '';
        const escaped = repoName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return text.replace(new RegExp(escaped, 'ig'), ' ');
    }

    function isPrereleaseContainer(container, repoName = '') {
        const card = getReleaseCard(container);
        if (hasPrereleaseBadge(card)) return true;

        const texts = extractReleaseDescriptorTexts(container, card);
        for (const raw of texts) {
            const cleaned = stripRepoNameFromText(raw, repoName);
            if (PRERELEASE_KEYWORD_RE.test(cleaned)) {
                return true;
            }
        }
        return false;
    }

    function pickPrimaryContainer(containers, { releasePreference = 'all', repoName = '' } = {}) {
        if (containers.length === 0) return { container: null, isLatest: false, isPrerelease: false };

        const describe = (container) => {
            const card = getReleaseCard(container);
            return {
                container,
                isLatest: hasLatestBadge(card),
                isPrerelease: isPrereleaseContainer(container, repoName)
            };
        };

        if (containers.length === 1) {
            return describe(containers[0]);
        }

        const metas = containers.map(describe);

        // 包含预览版（默认）：优先直接定位页面最顶部的最新版本（含 beta / alpha / rc / pre / nightly）
        if (releasePreference !== 'stable') {
            return metas[0];
        }

        // 仅正式版模式：优先 Latest 且非预览版 -> 其次首个非预览版 -> 再其次 Latest -> 最终兜底首个版本
        const latestStable = metas.find((item) => item.isLatest && !item.isPrerelease);
        if (latestStable) return latestStable;

        const firstStable = metas.find((item) => !item.isPrerelease);
        if (firstStable) return firstStable;

        const anyLatest = metas.find((item) => item.isLatest);
        if (anyLatest) return anyLatest;

        return metas[0];
    }

    // 校验具体 Tag 页下的容器是否已对应当前 URL 的 Tag（防止 SPA 切换期间旧 DOM 误触发）
    function doesContainerMatchCurrentTag(container) {
        const { tagRaw, tagDecoded } = getRepoContext();
        if (!tagRaw) return true;

        const matchesTagSegment = (segment) => {
            if (!segment) return false;
            const clean = segment.replace(/\/+$/, '');
            if (clean === tagRaw || clean === tagDecoded) return true;
            try {
                return decodeURIComponent(clean) === tagDecoded;
            } catch (e) {
                return false;
            }
        };

        const frag = container.querySelector(FRAGMENT_SELECTOR);
        if (frag) {
            const src = frag.getAttribute('src') || frag.getAttribute('data-deferred-src') || frag.getAttribute('data-src') || '';
            const m = src.match(/\/releases\/expanded_assets\/([^?#]+)/);
            if (m) return matchesTagSegment(m[1]);
        }

        const dlLink = container.querySelector('a[href*="/releases/download/"]');
        if (dlLink) {
            const href = (dlLink.getAttribute('href') || '').split('?')[0].split('#')[0];
            const m = href.match(/\/releases\/download\/(.+)\/[^/]+$/);
            if (m) return matchesTagSegment(m[1]);
        }

        const card = container.closest('section') || container.closest('[data-test-selector="release-card"]');
        const tagLink = card?.querySelector('a[href*="/releases/tag/"]');
        if (tagLink) {
            const href = (tagLink.getAttribute('href') || '').split('?')[0].split('#')[0];
            const m = href.match(/\/releases\/tag\/(.+)$/);
            if (m) return matchesTagSegment(m[1]);
        }

        return true;
    }

    function findAssetRow(anchor) {
        return anchor.closest('li.Box-row, div.Box-row, li') || anchor.parentElement;
    }

    // 统计全部可见附件列表行（含安装包、源码归档、发布证明 attestations，用于准确对照 "Show all N assets"）
    function countTotalVisibleAssetRows(container) {
        const rows = new Set();
        container
            .querySelectorAll('a[href*="/releases/download/"], a[href*="/archive/refs/"], a[href*="/attestations/"]')
            .forEach((link) => {
                if (link.closest('.markdown-body')) return;
                const row = findAssetRow(link);
                if (row && !isHiddenWithin(row, container)) {
                    rows.add(row);
                }
            });
        return rows.size;
    }

    function findShowAllButton(container) {
        const candidates = container.querySelectorAll(
            'button, a:not([href*="/releases/download/"]):not([href*="/archive/refs/"]):not([href*="/attestations/"]), summary, [role="button"]'
        );
        for (const el of candidates) {
            if (el.closest('.markdown-body')) continue;
            if (isHiddenWithin(el, container)) continue;
            const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
            const isClassMatch = /\buntruncate\b/i.test(el.className || '');
            const isTextMatch =
                /^(?:show|view)\s+all\s+\d*\s*assets$/i.test(text) ||
                /^(?:显示|展开|查看)\s*全部.*(?:\d+|assets|资产|附件|资源|文件)/i.test(text);
            if (isClassMatch || isTextMatch) {
                const numMatch = text.match(/(\d+)/);
                const expectedCount = numMatch ? parseInt(numMatch[1], 10) : 0;
                return { button: el, expectedCount };
            }
        }
        return null;
    }

    // 优先取 Fragment 自带地址，否则保留完整含斜杠 Tag 路径（如 gopls/v0.25.0）推导
    function deriveExpandedAssetsUrl(container) {
        const frag = container.querySelector(FRAGMENT_SELECTOR);
        if (frag) {
            const raw =
                frag.getAttribute('src') || frag.getAttribute('data-deferred-src') || frag.getAttribute('data-src');
            const safe = isSafeExpandedAssetsUrl(raw);
            if (safe) return safe.href;
        }

        const dlLink = container.querySelector('a[href*="/releases/download/"]');
        if (dlLink) {
            const href = (dlLink.getAttribute('href') || '').split('?')[0].split('#')[0];
            const m = href.match(/^(\/[^/]+\/[^/]+\/releases)\/download\/(.+)\/[^/]+$/);
            if (m) {
                const safe = isSafeExpandedAssetsUrl(`${m[1]}/expanded_assets/${m[2]}`);
                if (safe) return safe.href;
            }
        }

        const card =
            container.closest('section') ||
            container.closest('[data-test-selector="release-card"]') ||
            document;
        const tagLink = card.querySelector('a[href*="/releases/tag/"]');
        if (tagLink) {
            const href = (tagLink.getAttribute('href') || '').split('?')[0].split('#')[0];
            const m = href.match(/^(\/[^/]+\/[^/]+\/releases)\/tag\/(.+)$/);
            if (m) {
                const safe = isSafeExpandedAssetsUrl(`${m[1]}/expanded_assets/${m[2].replace(/\/+$/, '')}`);
                if (safe) return safe.href;
            }
        }

        const pathMatch = location.pathname.match(/^(\/[^/]+\/[^/]+\/releases)\/tag\/(.+)$/);
        if (pathMatch) {
            const safe = isSafeExpandedAssetsUrl(`${pathMatch[1]}/expanded_assets/${pathMatch[2].replace(/\/+$/, '')}`);
            if (safe) return safe.href;
        }
        return null;
    }

    function abortAllPendingFetches() {
        for (const controller of activeAbortControllers) {
            try {
                controller.abort();
            } catch (e) {}
        }
        activeAbortControllers.clear();
        inFlightUrlPromises.clear();
    }

    function resetContainerLoadState(container) {
        const prev = containerLoadState.get(container);
        if (prev) {
            if (prev.timerId) clearTimeout(prev.timerId);
            if (prev.controller) {
                try {
                    prev.controller.abort();
                } catch (e) {}
                activeAbortControllers.delete(prev.controller);
            }
            containerLoadState.delete(container);
        }
    }

    function scheduleContainerDeadlineCheck(container, state, delayMs) {
        if (state.timerId) clearTimeout(state.timerId);
        state.timerId = setTimeout(() => {
            state.timerId = null;
            if (container.isConnected && isReleasePage()) {
                scanAndHighlight();
            }
        }, Math.max(40, Math.ceil(delayMs)));
    }

    function fetchExpandedAssetsSafe(url, signal) {
        const safeUrl = isSafeExpandedAssetsUrl(url);
        if (!safeUrl) {
            return Promise.reject(new Error('Invalid expanded_assets URL'));
        }
        const key = safeUrl.href;
        if (inFlightUrlPromises.has(key)) {
            return inFlightUrlPromises.get(key);
        }

        const promise = fetch(key, {
            credentials: 'same-origin',
            mode: 'same-origin',
            redirect: 'error',
            signal,
            headers: {
                Accept: 'text/fragment+html, text/html;q=0.9'
            }
        })
            .then((resp) => {
                if (!resp.ok || resp.type === 'opaqueredirect') {
                    throw new Error(`HTTP ${resp.status}`);
                }
                if (resp.url && !isSafeExpandedAssetsUrl(resp.url)) {
                    throw new Error('Unexpected response URL');
                }
                const ct = (resp.headers.get('content-type') || '').toLowerCase();
                if (ct && !ct.includes('text/html') && !ct.includes('text/fragment+html')) {
                    throw new Error(`Unexpected content-type: ${ct}`);
                }
                return resp.text();
            })
            .finally(() => {
                inFlightUrlPromises.delete(key);
            });

        inFlightUrlPromises.set(key, promise);
        return promise;
    }

    // 激活延迟 <include-fragment>（先校验 URL 再写入 src，适用于主容器及用户手动展开的旧版本容器）
    function activateDeferredFragment(container) {
        const fragment = container.querySelector(FRAGMENT_SELECTOR);
        if (!fragment) return null;

        if (!fragment.getAttribute('src')) {
            const rawDeferred =
                fragment.getAttribute('data-deferred-src') || fragment.getAttribute('data-src');
            const safeDeferred = isSafeExpandedAssetsUrl(rawDeferred);
            if (!safeDeferred) return null;
            fragment.setAttribute('src', safeDeferred.href);
        } else if (!isSafeExpandedAssetsUrl(fragment.getAttribute('src'))) {
            return null;
        }

        unhideWithinContainer(fragment, container);
        fragment.removeAttribute('loading');
        try {
            if ('loading' in fragment) fragment.loading = 'eager';
        } catch (e) {}

        return fragment;
    }

    // 统一容器附件加载与展开状态机：返回 'ready' | 'loading' | 'partial' | 'failed'
    function ensureContainerAssetsLoaded(container, generation) {
        if (!container) return 'ready';

        if (container.tagName === 'DETAILS' && !container.open && !userCollapsedDetails.has(container)) {
            container.open = true;
        }

        let state = containerLoadState.get(container);
        if (!state) {
            state = {
                phase: 'idle',
                startedAt: 0,
                deadline: 0,
                expectedCount: 0,
                clicked: false,
                fallbackStarted: false,
                status: 'ready',
                controller: null,
                timerId: null
            };
            containerLoadState.set(container, state);
        }

        // 阶段一：若存在 <include-fragment>，完全由 Fragment 流程托管（避免与按钮兜底并发双发）
        const fragment = activateDeferredFragment(container);
        if (fragment) {
            const now = performance.now();
            if (state.phase !== 'fragment') {
                state.phase = 'fragment';
                state.startedAt = now;
                state.deadline = now + 4500;
                state.fallbackStarted = false;
                state.status = 'loading';
            }

            if (fragment.dataset.ghRshEventsBound !== '1') {
                fragment.dataset.ghRshEventsBound = '1';
                const onNativeSuccess = () => {
                    if (state.controller) {
                        try {
                            state.controller.abort();
                        } catch (e) {}
                        activeAbortControllers.delete(state.controller);
                        state.controller = null;
                    }
                    scheduleScan(40);
                };
                const onNativeError = () => {
                    // 原生加载失败时立即结束宽限期，尽快走兜底
                    state.startedAt = Math.min(state.startedAt, performance.now() - 1250);
                    scheduleScan(40);
                };
                fragment.addEventListener('load', onNativeSuccess, { once: true });
                fragment.addEventListener('loadend', onNativeSuccess, { once: true });
                fragment.addEventListener('error', onNativeError, { once: true });
            }

            if (state.status === 'failed' || state.status === 'partial') {
                return state.status;
            }

            const elapsed = now - state.startedAt;
            const NATIVE_GRACE_MS = 1200;

            if (now >= state.deadline) {
                if (state.controller) {
                    try {
                        state.controller.abort();
                    } catch (e) {}
                    activeAbortControllers.delete(state.controller);
                    state.controller = null;
                }
                state.status = countTotalVisibleAssetRows(container) > 0 ? 'partial' : 'failed';
                return state.status;
            }

            if (elapsed < NATIVE_GRACE_MS) {
                scheduleContainerDeadlineCheck(container, state, NATIVE_GRACE_MS - elapsed + 20);
                return 'loading';
            }

            if (!state.fallbackStarted) {
                state.fallbackStarted = true;
                const url = fragment.getAttribute('src') || '';
                const controller = new AbortController();
                state.controller = controller;
                activeAbortControllers.add(controller);

                fetchExpandedAssetsSafe(url, controller.signal)
                    .then((html) => {
                        activeAbortControllers.delete(controller);
                        if (state.controller === controller) state.controller = null;
                        if (controller.signal.aborted || generation !== routeGeneration || !container.isConnected || !isReleasePage()) {
                            return;
                        }
                        const cleanBody = sanitizeFetchedAssetsDom(html);
                        if (cleanBody && fragment.isConnected) {
                            const fragNode = document.createDocumentFragment();
                            while (cleanBody.firstChild) {
                                fragNode.appendChild(cleanBody.firstChild);
                            }
                            fragment.replaceWith(fragNode);
                            state.phase = 'idle';
                            state.status = 'ready';
                        } else if (fragment.isConnected) {
                            state.status = countTotalVisibleAssetRows(container) > 0 ? 'partial' : 'failed';
                        }
                        scheduleScan(30);
                    })
                    .catch(() => {
                        activeAbortControllers.delete(controller);
                        if (state.controller === controller) state.controller = null;
                        if (controller.signal.aborted || generation !== routeGeneration) return;
                        state.status = countTotalVisibleAssetRows(container) > 0 ? 'partial' : 'failed';
                        scheduleScan(40);
                    });
            }

            scheduleContainerDeadlineCheck(container, state, state.deadline - now + 20);
            return 'loading';
        }

        // 若此前在 fragment 阶段，现在 fragment 已被替换为真实 DOM，复位并继续检查是否被截断
        if (state.phase === 'fragment') {
            if (state.timerId) {
                clearTimeout(state.timerId);
                state.timerId = null;
            }
            if (state.controller) {
                try {
                    state.controller.abort();
                } catch (e) {}
                activeAbortControllers.delete(state.controller);
                state.controller = null;
            }
            state.phase = 'idle';
            state.fallbackStarted = false;
            state.status = 'ready';
        }

        // 阶段二：处理 "Show all N assets" 截断展开
        const showAllInfo = findShowAllButton(container);
        if (showAllInfo && !state.clicked) {
            state.clicked = true;
            state.phase = 'expand';
            state.startedAt = performance.now();
            state.deadline = state.startedAt + 3500;
            state.expectedCount = Math.max(state.expectedCount, showAllInfo.expectedCount);
            state.fallbackStarted = false;
            state.status = 'loading';
            try {
                showAllInfo.button.click();
            } catch (e) {}
        } else if (showAllInfo && showAllInfo.expectedCount > state.expectedCount) {
            state.expectedCount = showAllInfo.expectedCount;
        }

        // 解除 DOM 中已存在但被截断隐藏的附件行
        let revealedCount = 0;
        container
            .querySelectorAll('a[href*="/releases/download/"], a[href*="/archive/refs/"], a[href*="/attestations/"]')
            .forEach((link) => {
                if (link.closest('.markdown-body')) return;
                if (unhideWithinContainer(link, container)) {
                    revealedCount++;
                }
            });

        const visibleCount = countTotalVisibleAssetRows(container);
        const currentShowAll = findShowAllButton(container);

        if (currentShowAll) {
            const expected = Math.max(state.expectedCount, currentShowAll.expectedCount);
            if ((expected > 0 && visibleCount >= expected) || (expected === 0 && revealedCount > 0)) {
                const btnRow =
                    currentShowAll.button.closest('li.Box-row, div.Box-row, li') || currentShowAll.button;
                btnRow.classList.add('d-none');
                btnRow.hidden = true;
                state.phase = 'done';
                state.status = 'ready';
                return 'ready';
            }
        }

        // 按钮已消失且数量已满足预期（或从未进入展开阶段）
        if (state.phase !== 'expand') {
            return 'ready';
        }

        if (state.expectedCount === 0 || visibleCount >= state.expectedCount) {
            state.phase = 'done';
            state.status = 'ready';
            return 'ready';
        }

        if (state.status === 'partial' || state.status === 'failed') {
            return state.status;
        }

        // 即使按钮点击后短暂消失，在未达到 expectedCount 前仍由容器级 deadline 持续托管
        const now = performance.now();
        if (now >= state.deadline) {
            if (state.controller) {
                try {
                    state.controller.abort();
                } catch (e) {}
                activeAbortControllers.delete(state.controller);
                state.controller = null;
            }
            state.status = visibleCount > 0 ? 'partial' : 'failed';
            return state.status;
        }

        const elapsed = now - state.startedAt;
        const CLICK_GRACE_MS = 500;
        if (elapsed < CLICK_GRACE_MS) {
            scheduleContainerDeadlineCheck(container, state, CLICK_GRACE_MS - elapsed + 20);
            return 'loading';
        }

        if (!state.fallbackStarted) {
            state.fallbackStarted = true;
            const expandedUrl = deriveExpandedAssetsUrl(container);
            if (!expandedUrl) {
                state.status = visibleCount > 0 ? 'partial' : 'failed';
                return state.status;
            }

            const controller = new AbortController();
            state.controller = controller;
            activeAbortControllers.add(controller);

            fetchExpandedAssetsSafe(expandedUrl, controller.signal)
                .then((html) => {
                    activeAbortControllers.delete(controller);
                    if (state.controller === controller) state.controller = null;
                    if (controller.signal.aborted || generation !== routeGeneration || !container.isConnected || !isReleasePage()) {
                        return;
                    }
                    const cleanBody = sanitizeFetchedAssetsDom(html);
                    const newBox = cleanBody?.querySelector('.Box, ul');
                    const oldBox =
                        (currentShowAll?.button && currentShowAll.button.closest('.Box, ul')) ||
                        container.querySelector('.Box, ul');
                    if (newBox && oldBox && container.contains(oldBox)) {
                        oldBox.replaceWith(newBox);
                        const afterCount = countTotalVisibleAssetRows(container);
                        state.status = afterCount >= state.expectedCount ? 'ready' : 'partial';
                        state.phase = 'done';
                    } else {
                        state.status = visibleCount > 0 ? 'partial' : 'failed';
                    }
                    scheduleScan(30);
                })
                .catch(() => {
                    activeAbortControllers.delete(controller);
                    if (state.controller === controller) state.controller = null;
                    if (controller.signal.aborted || generation !== routeGeneration) return;
                    state.status = visibleCount > 0 ? 'partial' : 'failed';
                    scheduleScan(40);
                });
        }

        scheduleContainerDeadlineCheck(container, state, state.deadline - now + 20);
        return 'loading';
    }

    // ═══════════════════════════════════════════════════════════
    // §6  DOM 扫描、WeakMap 强校验缓存与最新版本定位
    // ═══════════════════════════════════════════════════════════

    function extractFilenameFromLink(anchor) {
        const href = anchor.getAttribute('href') || '';
        const cleanHref = href.split('?')[0].split('#')[0];
        const rawPart = cleanHref.substring(cleanHref.lastIndexOf('/') + 1);
        if (rawPart) {
            try {
                return decodeURIComponent(rawPart).trim();
            } catch (e) {
                return rawPart.trim();
            }
        }
        return (anchor.textContent || '').trim();
    }

    function clearHighlights(scope) {
        scope
            .querySelectorAll(
                '.gh-rsh-best, .gh-rsh-alt, .gh-rsh-mobile-best, .gh-rsh-mobile-alt, .gh-rsh-flash, .gh-rsh-flash-mobile'
            )
            .forEach((el) => {
                el.classList.remove(
                    'gh-rsh-best',
                    'gh-rsh-alt',
                    'gh-rsh-mobile-best',
                    'gh-rsh-mobile-alt',
                    'gh-rsh-flash',
                    'gh-rsh-flash-mobile'
                );
            });
        scope.querySelectorAll('.gh-rsh-badge').forEach((el) => el.remove());
    }

    function createBadgeElement(kind, fullText, shortText, titleText) {
        const badge = document.createElement('span');
        const variantClass =
            kind === 'best'
                ? 'gh-rsh-badge-best'
                : kind === 'mobile-best'
                  ? 'gh-rsh-badge-mobile-best'
                  : kind === 'mobile-alt'
                    ? 'gh-rsh-badge-mobile-alt'
                    : 'gh-rsh-badge-alt';
        badge.className = `gh-rsh-badge ${variantClass}`;
        if (titleText) badge.title = titleText;

        const fullSpan = document.createElement('span');
        fullSpan.className = 'gh-rsh-badge-full';
        fullSpan.textContent = fullText;

        const shortSpan = document.createElement('span');
        shortSpan.className = 'gh-rsh-badge-short';
        shortSpan.textContent = shortText;

        badge.appendChild(fullSpan);
        badge.appendChild(shortSpan);
        return badge;
    }

    function serializeProfileSig(profile) {
        if (!profile) return 'none';
        return `${profile.os}|${profile.arch}|${profile.winVersion || ''}|${profile.preferredFormat}|${profile.isManual ? 1 : 0}`;
    }

    function rankCandidatesForProfile(links, profile, repoName) {
        if (!profile) return [];
        const rowMap = new Map();
        for (let i = 0; i < links.length; i++) {
            const link = links[i];
            const row = findAssetRow(link);
            if (!row || rowMap.has(row)) continue;

            const filename = extractFilenameFromLink(link);
            const evaluation = evaluateAsset(filename, profile, repoName);
            if (evaluation) {
                rowMap.set(row, { row, link, filename, ...evaluation });
            }
        }
        return Array.from(rowMap.values()).sort(compareEvaluations);
    }

    function applyHighlightForCandidates(candidates, profile, { useMobilePalette = false, occupiedRows = null } = {}) {
        if (candidates.length === 0) return null;

        const best = candidates[0];
        const profileLabel = formatProfileLabel(profile, { includeManualTag: true });
        const bestRowClass = useMobilePalette ? 'gh-rsh-mobile-best' : 'gh-rsh-best';
        const altRowClass = useMobilePalette ? 'gh-rsh-mobile-alt' : 'gh-rsh-alt';
        const bestBadgeKind = useMobilePalette ? 'mobile-best' : 'best';
        const altBadgeKind = useMobilePalette ? 'mobile-alt' : 'alt';
        const bestFullText = useMobilePalette
            ? `★ 移动端推荐 (${profileLabel})`
            : `★ 推荐匹配 (${profileLabel})`;
        const bestShortText = useMobilePalette ? '★ 移动' : '★ 推荐';
        const altFullText = useMobilePalette ? '移动备选' : '兼容备选';
        let altCount = 0;

        candidates.forEach((item, idx) => {
            const alreadyOccupied = Boolean(occupiedRows && occupiedRows.has(item.row));
            if (idx === 0) {
                if (!alreadyOccupied) {
                    item.row.classList.add(bestRowClass);
                }
                const badge = createBadgeElement(
                    bestBadgeKind,
                    bestFullText,
                    bestShortText,
                    `${useMobilePalette ? '移动端推荐匹配' : '推荐匹配'}：${profileLabel}`
                );
                item.link.insertAdjacentElement('afterend', badge);
                if (occupiedRows) occupiedRows.add(item.row);
            } else if (
                !alreadyOccupied &&
                altCount < MAX_ALT_HIGHLIGHTS &&
                item.osConfidence === best.osConfidence &&
                item.isRealApp === best.isRealApp &&
                item.isNotAuxiliary === best.isNotAuxiliary &&
                item.buildTier >= Math.max(2, best.buildTier - 1) &&
                item.archTier >= Math.max(2, best.archTier - 1)
            ) {
                altCount++;
                item.row.classList.add(altRowClass);
                const badge = createBadgeElement(
                    altBadgeKind,
                    altFullText,
                    '备选',
                    useMobilePalette ? '移动端兼容备选' : '同平台兼容备选'
                );
                item.link.insertAdjacentElement('afterend', badge);
                if (occupiedRows) occupiedRows.add(item.row);
            }
        });

        return best;
    }

    function isCachedBestStillValid(container, best, expectedHref, rowClass, badgeClass) {
        if (best === null) return true;
        return (
            container.contains(best.row) &&
            best.row.contains(best.link) &&
            best.link.href === expectedHref &&
            (best.row.classList.contains(rowClass) || best.row.classList.contains('gh-rsh-best')) &&
            Boolean(best.row.querySelector(`.${badgeClass}`))
        );
    }

    function highlightSingleContainer(container, profiles, repoName) {
        const links = Array.from(container.querySelectorAll('a[href*="/releases/download/"]')).filter(
            (link) => !link.closest('.markdown-body') && Boolean(isValidReleaseDownloadUrl(link.href))
        );
        if (links.length === 0) {
            containerCacheMap.delete(container);
            clearHighlights(container);
            return { desktop: null, mobile: null };
        }

        const urls = links.map((link) => link.href);
        const sig = `${repoName}|D:${serializeProfileSig(profiles.desktop)}|M:${serializeProfileSig(profiles.mobile)}|${links.length}|${urls.join('\0')}`;
        const cached = containerCacheMap.get(container);
        const mobileUsesAltColor = profiles.isDual;
        const mobileRowClass = mobileUsesAltColor ? 'gh-rsh-mobile-best' : 'gh-rsh-best';
        const mobileBadgeClass = mobileUsesAltColor ? 'gh-rsh-badge-mobile-best' : 'gh-rsh-badge-best';

        if (
            cached &&
            cached.sig === sig &&
            isCachedBestStillValid(container, cached.desktopBest, cached.desktopHref, 'gh-rsh-best', 'gh-rsh-badge-best') &&
            isCachedBestStillValid(container, cached.mobileBest, cached.mobileHref, mobileRowClass, mobileBadgeClass)
        ) {
            return { desktop: cached.desktopBest, mobile: cached.mobileBest };
        }

        clearHighlights(container);

        const occupiedRows = new Set();
        const desktopCandidates = rankCandidatesForProfile(links, profiles.desktop, repoName);
        const desktopBest = applyHighlightForCandidates(desktopCandidates, profiles.desktop, {
            useMobilePalette: false,
            occupiedRows
        });

        const mobileCandidates = rankCandidatesForProfile(links, profiles.mobile, repoName);
        const mobileBest = applyHighlightForCandidates(mobileCandidates, profiles.mobile, {
            useMobilePalette: mobileUsesAltColor,
            occupiedRows
        });

        containerCacheMap.set(container, {
            sig,
            desktopBest,
            desktopHref: desktopBest ? desktopBest.link.href : '',
            mobileBest,
            mobileHref: mobileBest ? mobileBest.link.href : ''
        });

        return { desktop: desktopBest, mobile: mobileBest };
    }

    function cancelPendingScroll() {
        if (pendingScrollRafId !== null) {
            cancelAnimationFrame(pendingScrollRafId);
            pendingScrollRafId = null;
        }
    }

    function clearCurrentSelection() {
        cancelPendingScroll();
        currentBestRow = null;
        currentBestHref = '';
        currentDesktopBest = null;
        currentMobileBest = null;
        currentPrimaryContainer = null;
        currentScanContext = null;
    }

    function hideNavBarAndReset() {
        clearCurrentSelection();
        didAutoScrollPageKey = null;
        forceScrollNextScanPageKey = null;
        userInteractedPageKey = null;
        userSwitchedTargetPageKey = null;
        currentActiveTarget = 'desktop';
        const bar = document.getElementById(NAV_BAR_ID);
        if (bar) bar.hidden = true;
    }

    function buildSwitchMeta(profiles, activeTarget, desktopBest, mobileBest) {
        if (!profiles.isDual) {
            return { showSwitch: false, activeTarget, switchTitle: '', otherHasMatch: false };
        }
        const otherTarget = activeTarget === 'desktop' ? 'mobile' : 'desktop';
        const otherProfile = otherTarget === 'desktop' ? profiles.desktop : profiles.mobile;
        const otherBest = otherTarget === 'desktop' ? desktopBest : mobileBest;
        const otherLabel = formatProfileLabel(otherProfile, { includeManualTag: false });
        const curKind = activeTarget === 'desktop' ? '桌面端' : '移动端';
        const otherKind = otherTarget === 'desktop' ? '桌面端' : '移动端';
        const matchHint = otherBest ? ` · 已匹配 ${otherBest.filename}` : ' · 暂无匹配包';
        return {
            showSwitch: true,
            activeTarget,
            switchTitle: `当前${curKind}，点击切换${otherKind} (${otherLabel}${matchHint})`,
            otherHasMatch: Boolean(otherBest)
        };
    }

    function renderNavBarForCurrentSelection({ scrollOnSwitch = false } = {}) {
        if (!currentScanContext) return;
        const { profiles, primaryLoadStatus, scopeTitle, totalRows } = currentScanContext;

        const activeTarget = profiles.isDual
            ? currentActiveTarget === 'mobile'
                ? 'mobile'
                : 'desktop'
            : profiles.desktop
              ? 'desktop'
              : 'mobile';

        const activeProfile = activeTarget === 'desktop' ? profiles.desktop : profiles.mobile;
        const activeBest = activeTarget === 'desktop' ? currentDesktopBest : currentMobileBest;
        const activeLabel = formatProfileLabel(activeProfile, { includeManualTag: true });
        const tone = profiles.isDual && activeTarget === 'mobile' ? 'mobile' : 'desktop';
        const switchMeta = buildSwitchMeta(profiles, activeTarget, currentDesktopBest, currentMobileBest);

        if (primaryLoadStatus === 'loading') {
            currentBestRow = activeBest ? activeBest.row : null;
            currentBestHref = '';
            updateNavBarState({
                statusText: `已识别 ${activeLabel} · 正在展开${scopeTitle}全部安装包…`,
                tone,
                ...switchMeta
            });
            return;
        }

        if (primaryLoadStatus === 'failed' && !activeBest) {
            currentBestRow = null;
            currentBestHref = '';
            updateNavBarState({
                statusText: `${scopeTitle}附件加载失败`,
                showRetry: true,
                tone,
                ...switchMeta
            });
            return;
        }

        if (activeBest) {
            currentBestRow = activeBest.row;
            const highConfidenceDownload =
                primaryLoadStatus === 'ready' &&
                activeBest.osConfidence === 2 &&
                activeBest.isRealApp === 1 &&
                activeBest.buildTier >= 2 &&
                (activeProfile.arch !== 'unknown' || activeBest.isUniversal);

            currentBestHref = highConfidenceDownload ? activeBest.link.href : '';

            const statusPrefix =
                primaryLoadStatus === 'partial'
                    ? `附件加载不完整 · 暂匹配 ${activeLabel}`
                    : activeProfile.arch === 'unknown' && !activeBest.isUniversal
                      ? `架构未确认 · 候选 ${activeLabel}`
                      : `已匹配 ${activeLabel}`;

            updateNavBarState({
                statusText: statusPrefix,
                buttonText: `定位 ${activeBest.filename}`,
                buttonTitle: activeBest.filename,
                downloadHref: currentBestHref,
                showRetry: primaryLoadStatus === 'partial',
                tone,
                ...switchMeta
            });

            if (scrollOnSwitch && currentBestRow && document.contains(currentBestRow)) {
                scrollToRow(currentBestRow, currentPrimaryContainer, { isMobileTone: tone === 'mobile' });
            }
        } else {
            currentBestRow = null;
            currentBestHref = '';
            updateNavBarState({
                statusText:
                    primaryLoadStatus === 'partial'
                        ? `${scopeTitle}附件未完全展开，暂未找到匹配项`
                        : totalRows === 0
                          ? `${scopeTitle}暂无可下载附件`
                          : `${scopeTitle}未找到匹配 ${activeLabel} 的安装包`,
                showRetry: primaryLoadStatus === 'partial',
                tone,
                ...switchMeta
            });
        }
    }

    // 只在非主版本的 Assets 面板进入可视区后开始加载，避免下方版本同时发起请求。
    const assetViewportObserver = new IntersectionObserver((entries) => {
        if (!isReleasePage() || getPageKey() !== lastKnownPageKey) return;
        for (const { target, isIntersecting } of entries) {
            if (!isIntersecting || !target.isConnected || !watchedAssetContainers.has(target)) continue;
            watchedAssetContainers.delete(target);
            assetViewportObserver.unobserve(target);
            visibleAssetContainers.add(target);
            scheduleScan(0);
        }
    });

    function syncAssetViewportObserver(pendingContainers = new Set()) {
        for (const container of watchedAssetContainers) {
            if (pendingContainers.has(container)) continue;
            assetViewportObserver.unobserve(container);
            watchedAssetContainers.delete(container);
        }
        for (const container of pendingContainers) {
            if (watchedAssetContainers.has(container)) continue;
            watchedAssetContainers.add(container);
            assetViewportObserver.observe(container);
        }
    }

    function scanAndHighlight() {
        if (!syncObserverState()) {
            return;
        }

        const profiles = getEffectiveProfiles();
        const { desktop: desktopProfile, mobile: mobileProfile, isDual } = profiles;
        const { repo, tagRaw } = getRepoContext();
        const pageKey = getPageKey();
        const generation = routeGeneration;
        injectStyles();

        if (!desktopProfile && !mobileProfile) {
            syncAssetViewportObserver();
            clearCurrentSelection();
            const bothExplicitlyOff = userSettings.desktopOs === 'off' && userSettings.mobileOs === 'off';
            updateNavBarState({
                statusText: bothExplicitlyOff
                    ? '桌面端与移动端均已停用（可在脚本扩展菜单中开启）'
                    : '未能识别当前操作系统（可在脚本扩展菜单中手动指定）'
            });
            return;
        }

        const fallbackTarget = desktopProfile ? 'desktop' : 'mobile';
        if (!isDual) {
            currentActiveTarget = fallbackTarget;
        } else if (userSwitchedTargetPageKey !== pageKey) {
            currentActiveTarget = 'desktop';
        }

        const summaryProfile = currentActiveTarget === 'mobile' && mobileProfile ? mobileProfile : desktopProfile || mobileProfile;
        const summaryLabel = formatProfileLabel(summaryProfile, { includeManualTag: true });
        const summaryTone = isDual && currentActiveTarget === 'mobile' ? 'mobile' : 'desktop';

        const containers = getReleaseAssetContainers();
        if (containers.length === 0) {
            syncAssetViewportObserver();
            clearCurrentSelection();
            currentScanContext = { profiles, primaryLoadStatus: 'ready', scopeTitle: '当前版本', totalRows: 0 };
            const hasReleaseRoot = document.querySelector('#repo-content-turbo-frame, main');
            if (hasReleaseRoot) {
                updateNavBarState({
                    statusText: `当前环境：${summaryLabel} · 暂无预编译安装包`,
                    tone: summaryTone,
                    ...buildSwitchMeta(profiles, currentActiveTarget, null, null)
                });
            }
            return;
        }

        const { container: primaryContainer, isLatest, isPrerelease } = pickPrimaryContainer(containers, {
            releasePreference: userSettings.releasePreference,
            repoName: repo
        });
        currentPrimaryContainer = primaryContainer;

        // Tag 页 SPA 切换期间若 DOM 仍保留旧 Tag 附件，等待新内容替换，不消耗新页自动定位
        if (primaryContainer && !doesContainerMatchCurrentTag(primaryContainer)) {
            syncAssetViewportObserver();
            clearCurrentSelection();
            updateNavBarState({
                statusText: `正在切换至目标版本…`
            });
            return;
        }

        const primaryLoadStatus = ensureContainerAssetsLoaded(primaryContainer, generation);

        let primaryDesktopBest = null;
        let primaryMobileBest = null;
        const pendingContainers = new Set();
        const isTurboPreview = document.documentElement.hasAttribute('data-turbo-preview');
        for (const container of containers) {
            if (container === primaryContainer) {
                const matched = highlightSingleContainer(container, profiles, repo);
                primaryDesktopBest = matched.desktop;
                primaryMobileBest = matched.mobile;
                continue;
            }
            if (isTurboPreview || userCollapsedDetails.has(container)) continue;
            // 手动展开的面板立即处理，其他面板等到进入可视区。
            if (container.open || visibleAssetContainers.has(container)) {
                ensureContainerAssetsLoaded(container, generation);
                highlightSingleContainer(container, profiles, repo);
            } else {
                pendingContainers.add(container);
            }
        }
        syncAssetViewportObserver(pendingContainers);

        currentDesktopBest = primaryDesktopBest;
        currentMobileBest = primaryMobileBest;

        // 双端模式且用户未在当前页手动切换时：优先展示桌面端；若桌面端无匹配而移动端有匹配则自动回落移动端
        if (isDual && userSwitchedTargetPageKey !== pageKey) {
            currentActiveTarget = !primaryDesktopBest && primaryMobileBest ? 'mobile' : 'desktop';
        }

        const totalRows = primaryContainer ? countTotalVisibleAssetRows(primaryContainer) : 0;
        const scopeTitle = tagRaw ? '当前版本' : isPrerelease ? '最新预览版' : isLatest ? '最新版本' : '当前首个版本';
        currentScanContext = { profiles, primaryLoadStatus, scopeTitle, totalRows };

        const reliesOnDetectedArch = Boolean(
            (desktopProfile && desktopProfile.reliesOnDetectedArch) ||
                (mobileProfile && mobileProfile.reliesOnDetectedArch)
        );
        const waitingForArchRefine =
            reliesOnDetectedArch &&
            !profileRefined &&
            !profileWaitTimedOut &&
            Boolean(profileInitPromise);

        const activeBestNow = currentActiveTarget === 'mobile' ? primaryMobileBest : primaryDesktopBest;
        const activeProfileNow = currentActiveTarget === 'mobile' ? mobileProfile : desktopProfile;
        const activeLabelNow = formatProfileLabel(activeProfileNow, { includeManualTag: true });
        const activeToneNow = isDual && currentActiveTarget === 'mobile' ? 'mobile' : 'desktop';
        const switchMeta = buildSwitchMeta(profiles, currentActiveTarget, primaryDesktopBest, primaryMobileBest);

        if (primaryLoadStatus === 'loading') {
            currentBestRow = activeBestNow ? activeBestNow.row : null;
            currentBestHref = '';
            updateNavBarState({
                statusText: `已识别 ${activeLabelNow} · 正在展开${scopeTitle}全部安装包…`,
                tone: activeToneNow,
                ...switchMeta
            });
            return;
        }

        if (waitingForArchRefine) {
            currentBestRow = activeBestNow ? activeBestNow.row : null;
            currentBestHref = '';
            updateNavBarState({
                statusText: `正在确认系统架构…`,
                tone: activeToneNow,
                ...switchMeta
            });
            return;
        }

        if (primaryLoadStatus === 'failed' && !primaryDesktopBest && !primaryMobileBest) {
            currentBestRow = null;
            currentBestHref = '';
            updateNavBarState({
                statusText: `${scopeTitle}附件加载失败`,
                showRetry: true,
                tone: activeToneNow,
                ...switchMeta
            });
            return;
        }

        renderNavBarForCurrentSelection({ scrollOnSwitch: false });

        if (currentBestRow) {
            const isForcedScroll = forceScrollNextScanPageKey === pageKey;

            if (
                userSettings.autoScroll &&
                !isTurboPreview &&
                didAutoScrollPageKey !== pageKey &&
                userInteractedPageKey !== pageKey &&
                !location.hash &&
                (isForcedScroll || window.scrollY <= 120)
            ) {
                cancelPendingScroll();
                const targetRow = currentBestRow;
                const targetContainer = primaryContainer;
                const isMobileTone = isDual && currentActiveTarget === 'mobile';
                pendingScrollRafId = requestAnimationFrame(() => {
                    pendingScrollRafId = null;
                    const allowAnyScrollY = forceScrollNextScanPageKey === pageKey;
                    if (
                        generation !== routeGeneration ||
                        getPageKey() !== pageKey ||
                        !isReleasePage() ||
                        !userSettings.autoScroll ||
                        document.documentElement.hasAttribute('data-turbo-preview') ||
                        location.hash ||
                        userInteractedPageKey === pageKey ||
                        didAutoScrollPageKey === pageKey ||
                        (!allowAnyScrollY && window.scrollY > 120) ||
                        !targetRow.isConnected ||
                        currentBestRow !== targetRow
                    ) {
                        return;
                    }
                    forceScrollNextScanPageKey = null;
                    didAutoScrollPageKey = pageKey;
                    scrollToRow(targetRow, targetContainer, { isMobileTone });
                });
            }
        }
    }

    // ═══════════════════════════════════════════════════════════
    // §7  事件绑定：按需 DOM 观察、防抢滚检测与 SPA 路由监听
    // ═══════════════════════════════════════════════════════════

    let scanTimer = null;
    let scanDueAt = 0;
    function scheduleScan(delay = 80) {
        const dueAt = performance.now() + delay;
        if (scanTimer && scanDueAt <= dueAt) return;
        if (scanTimer) clearTimeout(scanTimer);
        scanDueAt = dueAt;
        scanTimer = setTimeout(() => {
            scanTimer = null;
            scanDueAt = 0;
            scanAndHighlight();
        }, delay);
    }

    let observedTarget = null;
    let observedParent = null;

    function isInternalScriptNode(node) {
        if (!node || node.nodeType !== 1) return false;
        return (
            node.id === NAV_BAR_ID ||
            node.id === SETTINGS_MODAL_ID ||
            node.id === STYLE_ID ||
            node.id === MODAL_STYLE_ID ||
            node.classList.contains('gh-rsh-badge')
        );
    }

    function isAssetRelevantNode(node) {
        if (!node || node.nodeType !== 1 || isInternalScriptNode(node)) return false;
        return Boolean(
            node.matches?.(
                `a[href*="/releases/download/"], a[href*="/archive/refs/"], a[href*="/attestations/"], details, include-fragment, .Box-row, li, section`
            ) ||
                node.querySelector?.(
                    `a[href*="/releases/download/"], a[href*="/archive/refs/"], ${FRAGMENT_SELECTOR}`
                )
        );
    }

    const observer = new MutationObserver((mutations) => {
        if (!isReleasePage()) {
            syncObserverState();
            return;
        }
        for (const m of mutations) {
            if (isInternalScriptNode(m.target)) continue;

            if (m.type === 'attributes') {
                const el = m.target;
                if (
                    el &&
                    el.nodeType === 1 &&
                    (el.tagName === 'INCLUDE-FRAGMENT' ||
                        (el.tagName === 'A' && (el.getAttribute('href') || '').includes('/releases/')))
                ) {
                    scheduleScan(60);
                    return;
                }
                continue;
            }

            for (const node of m.addedNodes) {
                if (isAssetRelevantNode(node)) {
                    scheduleScan(60);
                    return;
                }
            }
            for (const node of m.removedNodes) {
                if (isAssetRelevantNode(node)) {
                    scheduleScan(60);
                    return;
                }
            }
        }
    });

    // 浅层监听观察目标父节点，及时感知 Turbo Frame / main 被整块替换
    const rootReplacementObserver = new MutationObserver(() => {
        if (!isReleasePage()) {
            syncObserverState();
            return;
        }
        if (!observedTarget || !observedTarget.isConnected) {
            syncObserverState();
            scheduleScan(40);
        }
    });

    function syncObserverState() {
        if (!isReleasePage()) {
            syncAssetViewportObserver();
            if (observedTarget) {
                observer.disconnect();
                observedTarget = null;
            }
            if (observedParent) {
                rootReplacementObserver.disconnect();
                observedParent = null;
            }
            if (scanTimer) {
                clearTimeout(scanTimer);
                scanTimer = null;
                scanDueAt = 0;
            }
            abortAllPendingFetches();
            hideNavBarAndReset();
            return false;
        }

        const target = getReleaseRoot();

        if (observedTarget !== target || !observedTarget?.isConnected) {
            observer.disconnect();
            observer.observe(target, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['href', 'src', 'data-deferred-src', 'data-src']
            });
            observedTarget = target;

            rootReplacementObserver.disconnect();
            if (target !== document.body && target.parentElement) {
                observedParent = target.parentElement;
                rootReplacementObserver.observe(observedParent, { childList: true, subtree: false });
            } else {
                observedParent = null;
            }
        }
        return true;
    }

    // 记录用户主动滚动行为，立即取消待执行的自动滚动；忽略输入框/可编辑元素内的按键
    const SCROLL_KEYS = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', ' ', 'Home', 'End']);

    function isEditableTarget(target) {
        if (!target || target.nodeType !== 1) return false;
        const tag = target.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target.isContentEditable);
    }

    function markUserInteracted() {
        if (!isReleasePage()) return;
        userInteractedPageKey = getPageKey();
        forceScrollNextScanPageKey = null;
        cancelPendingScroll();
    }

    window.addEventListener('wheel', markUserInteracted, { passive: true });
    window.addEventListener('touchmove', markUserInteracted, { passive: true });
    window.addEventListener(
        'keydown',
        (e) => {
            if (SCROLL_KEYS.has(e.key) && !isEditableTarget(e.target)) {
                markUserInteracted();
            }
        },
        { passive: true }
    );

    // 仅针对 Assets 面板监听折叠/展开，尊重用户手动折叠行为
    document.addEventListener(
        'toggle',
        (e) => {
            if (!isReleasePage()) return;
            const target = e.target;
            if (!target || target.tagName !== 'DETAILS' || target.closest('.markdown-body')) return;
            const summary = target.querySelector(':scope > summary');
            const isAssetsDetails =
                (summary && ASSETS_SUMMARY_RE.test((summary.textContent || '').trim())) ||
                Boolean(target.querySelector(`${FRAGMENT_SELECTOR}, a[href*="/releases/download/"]`));
            if (!isAssetsDetails) return;

            if (target.open) {
                userCollapsedDetails.delete(target);
                scheduleScan(80);
            } else {
                userCollapsedDetails.add(target);
            }
        },
        true
    );

    function onRouteChange() {
        const nextPageKey = getPageKey();
        const pathChanged = nextPageKey !== lastKnownPageKey;
        if (pathChanged) {
            syncAssetViewportObserver();
            lastKnownPageKey = nextPageKey;
            routeGeneration++;
            abortAllPendingFetches();
            clearCurrentSelection();
            didAutoScrollPageKey = null;
            forceScrollNextScanPageKey = null;
            userInteractedPageKey = null;
            userSwitchedTargetPageKey = null;
            currentActiveTarget = 'desktop';
        }

        if (isReleasePage()) {
            scheduleScan(30);
        } else {
            syncObserverState();
        }
    }

    // Turbo 缓存快照前移除临时 UI 与高亮，防止克隆节点带入过期状态
    document.addEventListener('turbo:before-cache', () => {
        syncAssetViewportObserver();
        abortAllPendingFetches();
        clearCurrentSelection();
        document.getElementById(NAV_BAR_ID)?.remove();
        document.getElementById(SETTINGS_MODAL_ID)?.remove();
        document
            .querySelectorAll(
                '.gh-rsh-best, .gh-rsh-alt, .gh-rsh-mobile-best, .gh-rsh-mobile-alt, .gh-rsh-flash, .gh-rsh-flash-mobile'
            )
            .forEach((el) => {
                el.classList.remove(
                    'gh-rsh-best',
                    'gh-rsh-alt',
                    'gh-rsh-mobile-best',
                    'gh-rsh-mobile-alt',
                    'gh-rsh-flash',
                    'gh-rsh-flash-mobile'
                );
            });
        document.querySelectorAll('.gh-rsh-badge').forEach((el) => el.remove());
    });

    ['turbo:load', 'turbo:render', 'turbo:frame-load', 'pjax:end', 'popstate', 'pageshow'].forEach((evtName) => {
        window.addEventListener(evtName, onRouteChange);
    });

    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
        window.navigation.addEventListener('currententrychange', onRouteChange);
        window.navigation.addEventListener('navigatesuccess', onRouteChange);
    }

    // 兼容沙盒模式下的非 Turbo SPA 跳转（无需劫持 unsafeWindow.history）
    document.addEventListener(
        'click',
        (e) => {
            const anchor = e.target?.closest?.('a[href]');
            if (!anchor) return;
            setTimeout(() => {
                if (getPageKey() !== lastKnownPageKey) {
                    onRouteChange();
                }
            }, 150);
        },
        true
    );

    onRouteChange();
})();

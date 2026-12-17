//! The links Dibs writes and reads back: a clip, a Dibs note, or a file attached to a question.
//!
//! One home for their spelling on this side of the IPC; `src/surfaces/ask/links.ts` is the web
//! view's, and `tests/links.rs` holds the two to each other. Every writer and every reader goes
//! through these, because the readers are privacy sweeps — hiding a clip finds the threads that
//! cite it by its link (`store::conversations::redact_clip_on`), and a turn's sources are the clips
//! its links name (`sync::derived::cited_clips`) — and a spelling one writer used and one sweep did
//! not know would carry a hidden clip's text past it.
//!
//! They are resolved inside the app only. No URL scheme is registered in `Info.plist`, so macOS
//! never hands one to Dibs, and the web view turns them into citation chips rather than handing
//! them to `open_url` (`src/surfaces/ask/citations.ts`).
//!
//! 0.5.0 wrote another scheme; migration 13 rewrote every stored link Dibs made to this one
//! (`store::migrations`, whose shipped SQL spells the old one), except inside a clip's own text,
//! which is never rewritten. So one reader knows two, for good: the provider gate, which also reads
//! the old clip links a 0.5.0 answer kept as a clip carries ([`clips_cited_in_0_5_0_links`]). Every
//! other reader reads only these, and an old link draws as text.

/// A clip, followed by its id.
pub const CLIP: &str = "dibs://clip/";

/// A Dibs note, followed by its id.
pub const NOTE: &str = "dibs://note/";

/// A file attached to a question, followed by its absolute path — whose leading `/` is the link's.
pub const FILE: &str = "dibs://file";

/// The link to the clip `id`.
pub fn clip(id: &str) -> String {
    format!("{CLIP}{id}")
}

/// The link to the Dibs note `id`.
pub fn note(id: &str) -> String {
    format!("{NOTE}{id}")
}

/// A clip link as 0.5.0 wrote it, before its id: frozen, and spelled as bytes only, as the capture
/// hash domains are, because it names the product's earlier name and the name check refuses that
/// name in readable text everywhere else (`scripts/check-name.mjs`, `FROZEN_CONSTANTS`, which reads
/// these bytes, so the check and the constant cannot disagree).
///
/// It stays because what carries it stays. A clip is content-addressed, so migration 13 left the
/// old links inside a clip's text as they were, and a 0.5.0 answer kept as a clip still cites the
/// clips it quotes this way. The provider gate refuses a request carrying a hidden clip's text by
/// the clips its links name; without this, attaching that answer once a clip it quotes was hidden
/// would send the hidden clip's text to the provider (AGENTS.md §1.4). Its tests pin it to the
/// literal migration 13's SQL rewrote, the one record of what 0.5.0 wrote.
pub const OLD_CLIP: [u8; 14] = [0x6d, 0x61, 0x67, 0x70, 0x69, 0x65, 0x3a, 0x2f, 0x2f, 0x63, 0x6c, 0x69, 0x70, 0x2f];

/// [`OLD_CLIP`] as text.
pub fn old_clip() -> &'static str {
    std::str::from_utf8(&OLD_CLIP).expect("the old clip link is ASCII")
}

/// The clips `texts` cite in 0.5.0's clip links ([`OLD_CLIP`]), by `sync::derived::cited_clips`'s
/// grammar: the provider gate's second reading (`ai::provider::CompletionRequest::clip_references`)
/// and nothing else's, so that a 0.5.0 answer kept as a clip, quoting a clip hidden since, is
/// refused at the boundary as an answer in [`CLIP`]'s links would be.
pub fn clips_cited_in_0_5_0_links<'a>(texts: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    crate::sync::derived::cited_clips_after(old_clip(), texts)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The frozen bytes are the clip links migration 13 rewrote, read from its shipped SQL. Catches
    /// a byte of [`OLD_CLIP`] typed wrong: the gate would read a prefix no clip carries and refuse
    /// nothing, and the test that a 0.5.0 answer is refused would still pass, because it builds its
    /// old link from the same constant.
    #[test]
    fn the_old_clip_link_is_the_one_migration_13_rewrote() {
        assert_eq!(old_clip(), crate::store::migrations::rewritten_by_13(CLIP));
        assert_ne!(old_clip(), CLIP, "the premise: 0.5.0's links are another spelling");
    }

    /// The gate reads the old links by the same grammar as the new, and nothing else: each id once,
    /// in order, and a link in the new scheme is not taken for an old one. Catches a reader that
    /// drifted from `cited_clips` and missed the second link in an answer.
    #[test]
    fn the_old_clip_links_are_read_by_the_new_ones_grammar() {
        let answer = format!("[a]({old}c-1) and [b]({old}c-2), [a]({old}c-1), [n]({CLIP}c-3)", old = old_clip());
        assert_eq!(clips_cited_in_0_5_0_links([answer.as_str()]), ["c-1", "c-2"]);
        assert_eq!(crate::sync::derived::cited_clips([answer.as_str()]), ["c-3"]);
    }
}

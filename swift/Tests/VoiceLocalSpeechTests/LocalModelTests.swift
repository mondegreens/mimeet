import XCTest
@testable import copilot_localspeech

/// Which languages the on-device model reads, as its model card lists them.
final class LocalModelTests: XCTestCase {
    private let listed = ["bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt", "mt", "pl", "pt",
                          "ro", "sk", "sl", "es", "sv", "ru", "uk"]

    // Mutant: the model name sent to the worker is another model's name
    func testTheModelIsCalledTdtV3() {
        XCTAssertEqual(LocalModel.name, "tdt_v3")
    }

    // Mutant: a language is missing from or added to the list the model card gives
    func testTheListHoldsExactlyTheTwentyFiveLanguagesOfTheModelCard() {
        XCTAssertEqual(Set(LocalModel.languages), Set(listed))
        XCTAssertEqual(LocalModel.languages.count, 25)
    }

    // Mutant: reads() compares against a shorter list than the one it publishes
    func testEveryListedLanguageIsRead() {
        for tag in listed {
            XCTAssertTrue(LocalModel.reads(tag), tag)
        }
    }

    // Mutant: a language the model does not list is read, and its call would return text in the wrong language
    func testLanguagesOutsideTheListAreNotRead() {
        for tag in ["ja", "zh", "ko", "ar", "sq", "tr", "he", "hi", "sr", "nb", "no"] {
            XCTAssertFalse(LocalModel.reads(tag), tag)
        }
    }

    // Mutant: the whole tag is compared, so a regional tag of a listed language is refused
    func testARegionalOrScriptTagIsReadWhenItsPrimarySubtagIsListed() {
        XCTAssertTrue(LocalModel.reads("en-US"))
        XCTAssertTrue(LocalModel.reads("pt-BR"))
        XCTAssertTrue(LocalModel.reads("de-AT"))
        XCTAssertFalse(LocalModel.reads("sr-Latn"))
        XCTAssertFalse(LocalModel.reads("zh-Hans"))
        XCTAssertFalse(LocalModel.reads("ja-JP"))
    }

    // Mutant: the comparison is case sensitive, so a tag typed in capitals is refused
    func testTheTagIsComparedWithoutRegardToCase() {
        XCTAssertTrue(LocalModel.reads("EN"))
        XCTAssertTrue(LocalModel.reads("De-at"))
        XCTAssertTrue(LocalModel.reads("UK"))
        XCTAssertFalse(LocalModel.reads("JA"))
    }

    // Mutant: an empty tag matches the first listed language
    func testAnEmptyTagIsNotRead() {
        XCTAssertFalse(LocalModel.reads(""))
    }

    // Mutant: a call with no expected languages is refused although any language may be spoken
    func testAnEmptyListOfLanguagesIsServed() {
        XCTAssertTrue(LocalModel.readsAny([]))
    }

    // Mutant: every tag must be read, so one unlisted language refuses the whole request
    func testAListIsServedWhenAtLeastOneOfItsLanguagesIsRead() {
        XCTAssertTrue(LocalModel.readsAny(["ja", "en-US"]))
        XCTAssertTrue(LocalModel.readsAny(["uk"]))
    }

    // Mutant: a list of unlisted languages is served and the model returns text in a language it does not know
    func testAListOfUnlistedLanguagesIsNotServed() {
        XCTAssertFalse(LocalModel.readsAny(["ja", "ko"]))
        XCTAssertFalse(LocalModel.readsAny(["zh-Hans"]))
    }
}

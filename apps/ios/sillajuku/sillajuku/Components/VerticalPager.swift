import SwiftUI
import UIKit
import Observation

/// Full-screen vertical paging (Reels/Shorts-style) on a real `UIScrollView`
/// with `isPagingEnabled`: UIKit's own paging physics, one page per swipe,
/// Apple's snap animation. Each page is a SwiftUI view in its own
/// `UIHostingController`.
///
/// Replaces the Taste tab's SwiftUI `ScrollView` pager (2026-12-26). That one
/// went through ~25 rounds of tuning a custom `ScrollTargetBehavior` and a
/// `decelerationRate` set by walking the view hierarchy, which on iOS 26 finds
/// no `UIScrollView` and so never did anything. The speed and snap never felt
/// native.
///
/// Things that don't cross the hosting-controller boundary, so callers handle them:
/// - Custom environment values: inject them inside `page` (e.g. `tasteTheme`).
///   Trait-backed ones (color scheme, Dynamic Type) come through on their own.
/// - `onScrollVisibilityChange` has no SwiftUI scroll view to report against:
///   use `onPagerPageVisible` instead.
/// - Safe area: pages get none (`safeAreaRegions = []`); pad them yourself.
///
/// A vertical `ScrollView` inside a page should carry `pagerNestedScroll()`:
/// a drag that starts on it (while it has more to scroll) never moves the
/// pager, so reaching the list's end doesn't drag the whole page along.
struct VerticalPager<Page: View>: UIViewControllerRepresentable {
    let count: Int
    let state: VerticalPagerState
    @ViewBuilder let page: (Int) -> Page

    func makeUIViewController(context: Context) -> VerticalPagerController<Page> {
        let controller = VerticalPagerController<Page>(state: state)
        controller.update(count: count, page: page)
        return controller
    }

    func updateUIViewController(_ controller: VerticalPagerController<Page>, context: Context) {
        controller.update(count: count, page: page)
    }
}

/// The pager's current page, for chrome drawn over it (dots, buttons, haptics).
/// Keep reads of `currentPage` in small views of their own: a view that reads
/// it re-renders on every page turn, and if that's the view holding the pager,
/// every page re-renders mid-swipe.
@Observable
final class VerticalPagerState {
    /// The page the pager is on, or heading to: set as a swipe is released,
    /// not when it settles, so dots and haptics respond right away.
    var currentPage = 0

    @ObservationIgnored fileprivate var scrollHandler: ((Int, Bool) -> Void)?

    /// Move to a page (dot taps, "Back to Top").
    func scroll(to page: Int, animated: Bool = true) {
        scrollHandler?(page, animated)
    }
}

extension EnvironmentValues {
    /// False until at least 15% of this page has been on screen in a
    /// `VerticalPager`; then true for good. True everywhere outside a pager.
    @Entry var pagerPageVisible = true
}

extension View {
    /// Runs `action` once this view's pager page has come on screen, or
    /// straight away outside a pager. The pager's stand-in for
    /// `onScrollVisibilityChange` (which needs a SwiftUI scroll view).
    func onPagerPageVisible(perform action: @escaping () -> Void) -> some View {
        modifier(PagerPageVisibleAction(action: action))
    }
}

private struct PagerPageVisibleAction: ViewModifier {
    @Environment(\.pagerPageVisible) private var visible
    let action: () -> Void

    func body(content: Content) -> some View {
        content.onChange(of: visible, initial: true) { _, isVisible in
            if isVisible { action() }
        }
    }
}

extension View {
    /// Put on a vertical `ScrollView` inside a `VerticalPager` page: while it
    /// has more content than fits, a drag that starts on it scrolls only it,
    /// never the pager. No effect outside a pager.
    func pagerNestedScroll() -> some View {
        modifier(PagerNestedScroll())
    }
}

/// Where each page's nested scroll views are, in that page's coordinates,
/// and whether they currently have anything to scroll.
final class VerticalPagerNestedRegions {
    private struct Region {
        var frame: CGRect = .zero
        var scrollable = false
    }

    private var byPage: [Int: [UUID: Region]] = [:]

    fileprivate func setFrame(_ frame: CGRect, page: Int, id: UUID) {
        byPage[page, default: [:]][id, default: Region()].frame = frame
    }

    fileprivate func setScrollable(_ scrollable: Bool, page: Int, id: UUID) {
        byPage[page, default: [:]][id, default: Region()].scrollable = scrollable
    }

    fileprivate func remove(page: Int, id: UUID) {
        byPage[page]?[id] = nil
    }

    fileprivate func blocksPager(page: Int, at point: CGPoint) -> Bool {
        byPage[page]?.values.contains { $0.scrollable && $0.frame.contains(point) } ?? false
    }
}

struct PagerNestedContext {
    let regions: VerticalPagerNestedRegions
    let page: Int
}

extension EnvironmentValues {
    @Entry var pagerNestedContext: PagerNestedContext? = nil
}

private enum PagerSpace {
    static let page = "verticalPagerPage"
}

private struct PagerNestedScroll: ViewModifier {
    @Environment(\.pagerNestedContext) private var context
    @State private var id = UUID()

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(PagerSpace.page)) } action: { frame in
                guard let context else { return }
                context.regions.setFrame(frame, page: context.page, id: id)
            }
            // The heights rather than a Bool: any change in either (first
            // layout, rows loading, a drill-down) re-reports it.
            .onScrollGeometryChange(for: CGSize.self) { geo in
                CGSize(width: geo.containerSize.height, height: geo.contentSize.height)
            } action: { _, sizes in
                guard let context else { return }
                context.regions.setScrollable(sizes.height > sizes.width + 1, page: context.page, id: id)
            }
            .onDisappear {
                guard let context else { return }
                context.regions.remove(page: context.page, id: id)
            }
    }
}

/// One hosted page: the caller's view plus its visibility, filling the host
/// so its coordinate space matches the host view's.
struct VerticalPagerPage<Content: View>: View {
    let content: Content
    let visible: Bool
    let index: Int
    let regions: VerticalPagerNestedRegions

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .coordinateSpace(.named(PagerSpace.page))
            .environment(\.pagerPageVisible, visible)
            .environment(\.pagerNestedContext, PagerNestedContext(regions: regions, page: index))
    }
}

/// The pager's scroll view. Two guards against nested SwiftUI lists:
/// - its pan won't start on a nested list that can scroll (`blocksPan`);
/// - it ignores offsets it didn't ask for. On iOS 26 a SwiftUI `ScrollView`
///   pushed past its end hands the overscroll to the enclosing `UIScrollView`
///   by setting its offset directly, with this pan idle (seen in a simulator
///   harness: the whole page rubber-banded 125pt). So an offset is taken only
///   while this view is being dragged or settling, during its own animated
///   `scroll(to:)`, or when it lands exactly on a page (layout, jumps).
private final class PagerScrollView: UIScrollView {
    var blocksPan: ((CGPoint) -> Bool)?
    /// True during the pager's own animated scroll (dots, Back to Top, status bar tap).
    var isProgrammaticScroll = false

    override var contentOffset: CGPoint {
        get { super.contentOffset }
        set {
            guard isTracking || isDragging || isDecelerating || isProgrammaticScroll || isOnPage(newValue) else { return }
            super.contentOffset = newValue
        }
    }

    private func isOnPage(_ offset: CGPoint) -> Bool {
        let height = bounds.height
        guard height > 0 else { return true }
        return abs(offset.y - (offset.y / height).rounded() * height) < 0.5
    }

    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if gestureRecognizer === panGestureRecognizer,
           let blocksPan,
           blocksPan(gestureRecognizer.location(in: self)) {
            return false
        }
        return super.gestureRecognizerShouldBegin(gestureRecognizer)
    }
}

final class VerticalPagerController<Page: View>: UIViewController, UIScrollViewDelegate {
    private let state: VerticalPagerState
    private let scrollView = PagerScrollView()
    private let regions = VerticalPagerNestedRegions()
    private var hosts: [UIHostingController<VerticalPagerPage<Page>>] = []
    /// Pages that have been on screen (stays true; see `pagerPageVisible`).
    private var revealed: [Bool] = []
    private var page: ((Int) -> Page)?
    /// The page we're on, kept here as well as in `state`: reading `state`
    /// from `update` would make the representable observe it.
    private var index = 0
    private var laidOutSize: CGSize = .zero

    init(state: VerticalPagerState) {
        self.state = state
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
        scrollView.backgroundColor = .clear
        scrollView.isPagingEnabled = true
        scrollView.alwaysBounceVertical = true
        scrollView.showsVerticalScrollIndicator = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.delegate = self
        scrollView.blocksPan = { [weak self] point in
            guard let self else { return false }
            // `point` is in content coordinates: find the page, then its local point.
            let height = scrollView.bounds.height
            guard height > 0 else { return false }
            let page = Int((point.y / height).rounded(.down))
            let local = CGPoint(x: point.x, y: point.y - CGFloat(page) * height)
            return regions.blocksPager(page: page, at: local)
        }
        view.addSubview(scrollView)
        state.scrollHandler = { [weak self] page, animated in
            self?.scroll(to: page, animated: animated)
        }
    }

    func update(count: Int, page: @escaping (Int) -> Page) {
        self.page = page
        if hosts.count != count { rebuild(count: count, page: page) }
        for i in hosts.indices {
            hosts[i].rootView = pageView(i, page: page)
        }
    }

    private func rebuild(count: Int, page: (Int) -> Page) {
        for host in hosts {
            host.willMove(toParent: nil)
            host.view.removeFromSuperview()
            host.removeFromParent()
        }
        hosts = (0..<count).map { i in
            let host = UIHostingController(rootView: VerticalPagerPage(content: page(i), visible: false, index: i, regions: regions))
            host.safeAreaRegions = []
            host.view.backgroundColor = .clear
            addChild(host)
            scrollView.addSubview(host.view)
            host.didMove(toParent: self)
            return host
        }
        revealed = Array(repeating: false, count: count)
        index = min(index, max(count - 1, 0))
        laidOutSize = .zero // re-place pages and the offset on the next layout
        view.setNeedsLayout()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let size = view.bounds.size
        scrollView.frame = view.bounds
        guard size.height > 0, size != laidOutSize else { return }
        laidOutSize = size
        for (i, host) in hosts.enumerated() {
            host.view.frame = CGRect(x: 0, y: CGFloat(i) * size.height, width: size.width, height: size.height)
        }
        scrollView.contentSize = CGSize(width: size.width, height: size.height * CGFloat(hosts.count))
        scrollView.contentOffset = CGPoint(x: 0, y: CGFloat(index) * size.height)
        setPage(index)
        revealVisiblePages()
    }

    func scroll(to target: Int, animated: Bool) {
        guard !hosts.isEmpty, scrollView.bounds.height > 0 else { return }
        let target = min(max(target, 0), hosts.count - 1)
        setPage(target)
        let offset = CGPoint(x: 0, y: CGFloat(target) * scrollView.bounds.height)
        if animated && offset != scrollView.contentOffset { scrollView.isProgrammaticScroll = true }
        scrollView.setContentOffset(offset, animated: animated)
    }

    // MARK: UIScrollViewDelegate

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        revealVisiblePages()
    }

    func scrollViewWillEndDragging(
        _ scrollView: UIScrollView,
        withVelocity velocity: CGPoint,
        targetContentOffset: UnsafeMutablePointer<CGPoint>
    ) {
        setPage(pageAt(targetContentOffset.pointee.y))
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        setPage(pageAt(scrollView.contentOffset.y))
    }

    func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) {
        self.scrollView.isProgrammaticScroll = false
        setPage(pageAt(scrollView.contentOffset.y))
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        self.scrollView.isProgrammaticScroll = true
        return true
    }

    func scrollViewDidScrollToTop(_ scrollView: UIScrollView) {
        self.scrollView.isProgrammaticScroll = false
        setPage(0)
    }

    // MARK: Helpers

    private func pageView(_ i: Int, page: (Int) -> Page) -> VerticalPagerPage<Page> {
        VerticalPagerPage(content: page(i), visible: revealed[i], index: i, regions: regions)
    }

    private func pageAt(_ y: CGFloat) -> Int {
        let height = scrollView.bounds.height
        guard height > 0, !hosts.isEmpty else { return 0 }
        return min(max(Int((y / height).rounded()), 0), hosts.count - 1)
    }

    private func setPage(_ page: Int) {
        index = page
        if state.currentPage != page { state.currentPage = page }
    }

    /// Marks pages at least 15% on screen as visible (once), the same
    /// threshold the reveal animations used with `onScrollVisibilityChange`.
    private func revealVisiblePages() {
        let height = scrollView.bounds.height
        guard height > 0, let page else { return }
        let top = scrollView.contentOffset.y
        for i in hosts.indices where !revealed[i] {
            let pageTop = CGFloat(i) * height
            let overlap = min(top + height, pageTop + height) - max(top, pageTop)
            guard overlap >= 0.15 * height else { continue }
            revealed[i] = true
            hosts[i].rootView = pageView(i, page: page)
        }
    }
}

// Generates Retina Menu Bar template icons (statusbar.png / statusbar@2x.png)
// and the DMG installer Finder background image (dmg-background.png, 660x420 @2x)
// using pure macOS AppKit / CoreGraphics (zero third-party image dependencies).

#import <Cocoa/Cocoa.h>

static NSData *pngDataFromBitmap(NSBitmapImageRep *rep) {
  return [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
}

static void writeStatusBarIcons(NSString *svgPath, NSString *outDir) {
  NSImage *svg = [[NSImage alloc] initWithContentsOfFile:svgPath];
  int sizes[2] = {18, 36};
  NSArray<NSString *> *names = @[ @"statusbar.png", @"statusbar@2x.png" ];
  for (int i = 0; i < 2; i++) {
    int px = sizes[i];
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc]
        initWithBitmapDataPlanes:NULL
                      pixelsWide:px
                      pixelsHigh:px
                   bitsPerSample:8
                 samplesPerPixel:4
                        hasAlpha:YES
                        isPlanar:NO
                  colorSpaceName:NSCalibratedRGBColorSpace
                     bytesPerRow:0
                    bitsPerPixel:0];
    rep.size = NSMakeSize(18, 18);
    [NSGraphicsContext saveGraphicsState];
    [NSGraphicsContext
        setCurrentContext:[NSGraphicsContext
                              graphicsContextWithBitmapImageRep:rep]];
    [[NSColor clearColor] setFill];
    NSRectFill(NSMakeRect(0, 0, 18, 18));
    if (svg && svg.size.width > 0 && svg.size.height > 0) {
      CGFloat aspect = svg.size.width / svg.size.height;
      CGFloat w = 16.5;
      CGFloat h = w / aspect;
      NSRect dst = NSMakeRect((18.0 - w) * 0.5, (18.0 - h) * 0.5, w, h);
      [svg drawInRect:dst
             fromRect:NSZeroRect
            operation:NSCompositingOperationSourceOver
             fraction:1.0];
    } else {
      NSDictionary *attrs = @{
        NSFontAttributeName : [NSFont boldSystemFontOfSize:13],
        NSForegroundColorAttributeName : [NSColor blackColor]
      };
      [@"M" drawAtPoint:NSMakePoint(3.5, 1.5) withAttributes:attrs];
    }
    [NSGraphicsContext restoreGraphicsState];
    NSString *target = [outDir stringByAppendingPathComponent:names[i]];
    [pngDataFromBitmap(rep) writeToFile:target atomically:YES];
  }
}

static void writeDmgBackground(NSString *outPath, NSString *versionStr) {
  // Logical Finder window: 660 x 420 pt -> 1320 x 840 px (@2x 144 DPI)
  const CGFloat logicW = 660.0;
  const CGFloat logicH = 420.0;
  NSBitmapImageRep *rep = [[NSBitmapImageRep alloc]
      initWithBitmapDataPlanes:NULL
                    pixelsWide:(NSInteger)(logicW * 2)
                    pixelsHigh:(NSInteger)(logicH * 2)
                 bitsPerSample:8
               samplesPerPixel:4
                      hasAlpha:YES
                      isPlanar:NO
                colorSpaceName:NSCalibratedRGBColorSpace
                   bytesPerRow:0
                  bitsPerPixel:0];
  rep.size = NSMakeSize(logicW, logicH);

  [NSGraphicsContext saveGraphicsState];
  [NSGraphicsContext
      setCurrentContext:[NSGraphicsContext
                            graphicsContextWithBitmapImageRep:rep]];

  // Clean architectural studio surface (#F8FAFC -> #F1F5F9 subtle vertical wash)
  NSColor *topBg = [NSColor colorWithSRGBRed:0.980 green:0.984 blue:0.992 alpha:1.0];
  NSColor *botBg = [NSColor colorWithSRGBRed:0.949 green:0.961 blue:0.976 alpha:1.0];
  NSGradient *grad = [[NSGradient alloc] initWithStartingColor:botBg endingColor:topBg];
  [grad drawInRect:NSMakeRect(0, 0, logicW, logicH) angle:90.0];

  // Top title & subtitle (CoreGraphics Y=0 is bottom, so top is logicH - y)
  NSMutableParagraphStyle *center = [[NSMutableParagraphStyle alloc] init];
  center.alignment = NSTextAlignmentCenter;

  NSDictionary *titleAttrs = @{
    NSFontAttributeName : [NSFont systemFontOfSize:19 weight:NSFontWeightSemibold],
    NSForegroundColorAttributeName :
        [NSColor colorWithSRGBRed:0.059 green:0.090 blue:0.165 alpha:1.0],
    NSParagraphStyleAttributeName : center
  };
  [@"Moltskin" drawInRect:NSMakeRect(0, logicH - 68, logicW, 28)
           withAttributes:titleAttrs];

  NSString *subText = [NSString
      stringWithFormat:@"v%@ · 将左侧图标拖入右侧 Applications 文件夹即可安装",
                       versionStr];
  NSDictionary *subAttrs = @{
    NSFontAttributeName : [NSFont systemFontOfSize:12.5 weight:NSFontWeightRegular],
    NSForegroundColorAttributeName :
        [NSColor colorWithSRGBRed:0.392 green:0.455 blue:0.545 alpha:1.0],
    NSParagraphStyleAttributeName : center
  };
  [subText drawInRect:NSMakeRect(0, logicH - 94, logicW, 20)
       withAttributes:subAttrs];

  // Subtle drop-zone cards behind icon centers (Finder y=215 from top => CG y = 420 - 215 = 205)
  CGFloat cardW = 148.0;
  CGFloat cardH = 148.0;
  CGFloat centerY = logicH - 215.0;
  CGFloat leftX = 185.0;
  CGFloat rightX = 475.0;

  for (NSNumber *cxNum in @[ @(leftX), @(rightX) ]) {
    CGFloat cx = [cxNum doubleValue];
    NSRect r = NSMakeRect(cx - cardW * 0.5, centerY - cardH * 0.5, cardW, cardH);
    NSBezierPath *card = [NSBezierPath bezierPathWithRoundedRect:r xRadius:20 yRadius:20];
    [[NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:0.65] setFill];
    [card fill];
    [[NSColor colorWithSRGBRed:0.84 green:0.87 blue:0.91 alpha:0.85] setStroke];
    card.lineWidth = 1.0;
    [card stroke];
  }

  // Crisp directional arrow from leftX to rightX at centerY
  NSColor *arrowColor =
      [NSColor colorWithSRGBRed:0.580 green:0.639 blue:0.722 alpha:1.0];
  [arrowColor setStroke];
  NSBezierPath *shaft = [NSBezierPath bezierPath];
  shaft.lineWidth = 2.2;
  shaft.lineCapStyle = NSLineCapStyleRound;
  shaft.lineJoinStyle = NSLineJoinStyleRound;
  [shaft moveToPoint:NSMakePoint(leftX + 94, centerY)];
  [shaft lineToPoint:NSMakePoint(rightX - 94, centerY)];
  [shaft moveToPoint:NSMakePoint(rightX - 103, centerY + 8.5)];
  [shaft lineToPoint:NSMakePoint(rightX - 93, centerY)];
  [shaft lineToPoint:NSMakePoint(rightX - 103, centerY - 8.5)];
  [shaft stroke];

  // Bottom hint
  NSDictionary *footAttrs = @{
    NSFontAttributeName : [NSFont systemFontOfSize:11 weight:NSFontWeightRegular],
    NSForegroundColorAttributeName :
        [NSColor colorWithSRGBRed:0.52 green:0.58 blue:0.66 alpha:1.0],
    NSParagraphStyleAttributeName : center
  };
  [@"内置独立运行环境与自研 Chromium 158 防关联内核 · 双击即用 · 零外部依赖"
          drawInRect:NSMakeRect(0, 24, logicW, 18)
      withAttributes:footAttrs];

  [NSGraphicsContext restoreGraphicsState];
  [pngDataFromBitmap(rep) writeToFile:outPath atomically:YES];
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc < 5) {
      fprintf(stderr, "Usage: render_dmg_assets <chameleon.svg> <icon_out_dir> <dmg_bg_out.png> <version>\n");
      return 1;
    }
    NSString *svgPath = [NSString stringWithUTF8String:argv[1]];
    NSString *iconOutDir = [NSString stringWithUTF8String:argv[2]];
    NSString *dmgBgOut = [NSString stringWithUTF8String:argv[3]];
    NSString *verStr = [NSString stringWithUTF8String:argv[4]];

    writeStatusBarIcons(svgPath, iconOutDir);
    writeDmgBackground(dmgBgOut, verStr);
  }
  return 0;
}
